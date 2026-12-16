import {
  Injectable,
  OnModuleDestroy,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Client, ClientBase, Pool, PoolClient } from 'pg';

export interface ProjectDbCredentials {
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
}

/** A dedicated connection to one project's database, opened by openIsolatedClient. */
export interface IsolatedProjectClient {
  client: Client;
  /** Backend process id, for pg_cancel_backend / pg_terminate_backend. */
  backendPid: number;
  /** Role the session authenticated as (session_user). */
  sessionUser: string;
  /** Ends the connection; never throws. */
  close(): Promise<void>;
  /** Destroys the socket immediately (last resort when the server does not respond). */
  destroy(): void;
}

export interface TenantExecutionContext {
  apiRole: 'anon' | 'authenticated' | 'service_role';
  userId?: string | null;
  tenantId?: string | null;
  tenantRole?: string | null;
  claims?: Record<string, unknown>;
}

/** Error code returned to clients whenever a project's own database cannot be used. */
export const PROJECT_DATABASE_UNAVAILABLE = 'PROJECT_DATABASE_UNAVAILABLE';

/** The 503 every caller gets when a project's own database cannot be used. Never names hosts, roles or reasons. */
export function projectDatabaseUnavailable(
  message = "The project's database is not available right now. The request was not run.",
): ServiceUnavailableException {
  return new ServiceUnavailableException({ message, error: PROJECT_DATABASE_UNAVAILABLE });
}

/** After a failed connection, further attempts for the same project fail fast for this long. */
const UNREACHABLE_BACKOFF_MS = 5_000;

/** Default per-statement limit for REST and GraphQL requests on a project database. */
export const DEFAULT_TENANT_STATEMENT_TIMEOUT_MS = 15_000;

/**
 * statement_timeout for tenant transactions: TENANT_STATEMENT_TIMEOUT_MS when it is a whole
 * number between 1000 and 120000, otherwise the 15 s default.
 */
export function tenantStatementTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.TENANT_STATEMENT_TIMEOUT_MS?.trim();
  if (!raw || !/^\d+$/.test(raw)) return DEFAULT_TENANT_STATEMENT_TIMEOUT_MS;
  const n = Number(raw);
  return n >= 1_000 && n <= 120_000 ? n : DEFAULT_TENANT_STATEMENT_TIMEOUT_MS;
}

/**
 * Connections to project databases.
 *
 * Every connection goes to the project's own database as the project's own role. There is no
 * fallback: when the project database cannot be used (unusable or mismatched credentials,
 * credentials that name the platform database or role, connection failure, unexpected session
 * identity, or a restricted role that cannot be applied) the request fails with 503
 * PROJECT_DATABASE_UNAVAILABLE and nothing runs. Nothing here ever connects to the platform
 * (control-plane) database.
 */
@Injectable()
export class ProjectConnectionManager implements OnModuleDestroy {
  private readonly logger = new Logger(ProjectConnectionManager.name);
  private readonly pools = new Map<string, Pool>();
  /** Pool key -> time until which connection attempts fail fast. */
  private readonly unreachableUntil = new Map<string, number>();
  /** Pool keys whose session identity has been verified. */
  private readonly verifiedPools = new Set<string>();

  constructor(private readonly config: ConfigService) {}

  private resolveEffectiveEndpoint(credentials: ProjectDbCredentials): {
    host: string;
    port: number;
  } {
    let effectiveHost = credentials.host;
    let effectivePort = credentials.port;

    // Projects provisioned without DB_HOST were stored as localhost; when the platform runs
    // against a remote cluster, their databases live on that cluster's host.
    if (effectiveHost === 'localhost' || effectiveHost === '127.0.0.1') {
      const dbUrl =
        this.config.get<string>('DATABASE_URL') ||
        this.config.get<string>('PROVISIONER_DATABASE_URL');
      if (dbUrl && !dbUrl.includes('localhost') && !dbUrl.includes('127.0.0.1')) {
        try {
          const parsed = new URL(dbUrl);
          effectiveHost = parsed.hostname;
          effectivePort = parsed.port ? parseInt(parsed.port, 10) : 5432;
        } catch {
          // ignore parsing error
        }
      }
    }

    return { host: effectiveHost, port: effectivePort };
  }

  private shouldUseSsl(effectiveHost: string): boolean {
    const dbUrl = this.config.get<string>('DATABASE_URL') ?? '';
    return (
      effectiveHost.includes('render.com') ||
      dbUrl.includes('sslmode=require') ||
      (effectiveHost.includes('.') && dbUrl.includes('render.com'))
    );
  }

  /**
   * True when the credentials name the platform's own database or role (from
   * DATABASE_URL / PROVISIONER_DATABASE_URL). Project traffic must never run there.
   */
  private isPlatformTarget(credentials: ProjectDbCredentials): boolean {
    for (const key of ['DATABASE_URL', 'PROVISIONER_DATABASE_URL']) {
      const url = this.config.get<string>(key);
      if (!url) continue;
      try {
        const parsed = new URL(url);
        const platformDb = decodeURIComponent(parsed.pathname.replace(/^\//, ''));
        const platformUser = decodeURIComponent(parsed.username);
        if (platformDb && platformDb === credentials.database) return true;
        if (platformUser && platformUser === credentials.user) return true;
      } catch {
        // Unparseable URL: nothing to compare against.
      }
    }
    return false;
  }

  /**
   * Reason the credentials must not be used, or null when they may be tried.
   * Provisioned projects use database skynode_proj_<ref> with role proj_<ref>_admin. A role can
   * usually CONNECT to other databases, so a mismatched pair is never trusted.
   */
  private unusableReason(credentials: ProjectDbCredentials): string | null {
    if (!credentials.password) return 'the stored project credentials cannot be used';
    if (!credentials.database || !credentials.user) return 'the project database or role is missing';
    if (this.isPlatformTarget(credentials)) return 'the credentials point at the platform database or role';
    const dbRef = /^skynode_proj_([a-z0-9_]+)$/i.exec(credentials.database)?.[1];
    const roleRef = /^proj_([a-z0-9_]+)_admin$/i.exec(credentials.user)?.[1];
    if (dbRef && roleRef && dbRef !== roleRef) return 'the database and role belong to different projects';
    return null;
  }

  /**
   * Checks that a fresh session is the project's database and role, and that the role is not a
   * superuser or able to create roles. Throws with a reason (for logs) otherwise.
   */
  private async assertSessionIdentity(
    client: Pick<ClientBase, 'query'>,
    credentials: ProjectDbCredentials,
  ): Promise<{ pid: number; user: string }> {
    const { rows } = await client.query(
      `SELECT current_database() AS db, session_user AS usr, pg_backend_pid() AS pid,
              r.rolsuper AS is_super, r.rolcreaterole AS can_create_roles
         FROM pg_catalog.pg_roles r
        WHERE r.rolname = session_user`,
    );
    const row = rows[0];
    if (!row || row.db !== credentials.database || row.usr !== credentials.user) {
      throw new Error('the session is not the expected project database and role');
    }
    if (row.is_super || row.can_create_roles) {
      throw new Error('the project role is a superuser or can create roles');
    }
    return { pid: Number(row.pid), user: String(row.usr) };
  }

  /**
   * Opens a dedicated, unpooled connection to the project's own database, for running
   * untrusted SQL (the SQL editor). The caller owns the connection and must call close().
   * Throws 503 when the project's database cannot be used.
   */
  async openIsolatedClient(
    credentials: ProjectDbCredentials,
    options: { applicationName?: string; connectTimeoutMs?: number } = {},
  ): Promise<IsolatedProjectClient> {
    const refuse = (reason: string) => {
      this.logger.warn(`Refused isolated connection to ${credentials.database}: ${reason}`);
      return projectDatabaseUnavailable(
        "The project's database is not available for SQL queries right now. No query was run.",
      );
    };

    const unusable = this.unusableReason(credentials);
    if (unusable) throw refuse(unusable);

    const { host, port } = this.resolveEffectiveEndpoint(credentials);
    const client = new Client({
      host,
      port,
      database: credentials.database,
      user: credentials.user,
      password: credentials.password,
      ssl: this.shouldUseSsl(host) ? { rejectUnauthorized: false } : undefined,
      connectionTimeoutMillis: options.connectTimeoutMs ?? 5000,
      application_name: options.applicationName ?? 'skynode-sql-editor',
    });
    // Without a listener, a socket error after connect would crash the process.
    client.on('error', (err) => {
      this.logger.debug(`Isolated connection to ${credentials.database} closed: ${err.message}`);
    });

    const destroy = () => {
      const stream = (client as unknown as { connection?: { stream?: { destroy(): void } } }).connection
        ?.stream;
      stream?.destroy();
    };
    const close = async () => {
      let timer: NodeJS.Timeout | undefined;
      const timedOut = new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), 2000);
      });
      const outcome = await Promise.race([client.end().then(() => 'ended' as const, () => 'ended' as const), timedOut]);
      clearTimeout(timer);
      if (outcome === 'timeout') destroy();
    };

    try {
      await client.connect();
    } catch (err: any) {
      await close();
      throw refuse(`connection failed (${err?.code ?? err?.message ?? 'unknown error'})`);
    }

    try {
      const identity = await this.assertSessionIdentity(client, credentials);
      return { client, backendPid: identity.pid, sessionUser: identity.user, close, destroy };
    } catch (err: any) {
      await close();
      throw refuse(err?.code ? `identity check failed (${err.code})` : String(err?.message ?? 'identity check failed'));
    }
  }

  private getPoolKey(credentials: ProjectDbCredentials): string {
    const { host, port } = this.resolveEffectiveEndpoint(credentials);
    return `${host}:${port}/${credentials.database}/${credentials.user}`;
  }

  /** Get or create the connection pool for one project database and role. */
  private getPool(credentials: ProjectDbCredentials, key: string): Pool {
    let pool = this.pools.get(key);
    if (!pool) {
      const { host, port } = this.resolveEffectiveEndpoint(credentials);
      pool = new Pool({
        host,
        port,
        database: credentials.database,
        user: credentials.user,
        password: credentials.password,
        ssl: this.shouldUseSsl(host) ? { rejectUnauthorized: false } : undefined,
        max: 5,
        idleTimeoutMillis: 30000,
        connectionTimeoutMillis: 4000,
        application_name: 'skynode-api',
      });

      pool.on('error', (err) => {
        this.logger.warn(`Pool error for database ${credentials.database}: ${err.message}`);
      });

      this.pools.set(key, pool);
      this.logger.debug(`Created connection pool for ${credentials.database}`);
    }

    return pool;
  }

  private async dropPool(key: string): Promise<void> {
    const pool = this.pools.get(key);
    this.pools.delete(key);
    this.verifiedPools.delete(key);
    if (pool) await pool.end().catch(() => {});
  }

  /**
   * Acquires a client connected to the project's own database as the project's role.
   * Throws 503 PROJECT_DATABASE_UNAVAILABLE instead of falling back anywhere.
   */
  private async acquireClient(credentials: ProjectDbCredentials): Promise<PoolClient> {
    const refuse = (reason: string) => {
      this.logger.warn(`Refused connection to project database ${credentials.database}: ${reason}`);
      return projectDatabaseUnavailable();
    };

    const unusable = this.unusableReason(credentials);
    if (unusable) throw refuse(unusable);

    const key = this.getPoolKey(credentials);
    const blockedUntil = this.unreachableUntil.get(key);
    if (blockedUntil && Date.now() < blockedUntil) {
      throw refuse('it was unreachable moments ago');
    }

    const pool = this.getPool(credentials, key);
    let client: PoolClient;
    try {
      client = await pool.connect();
    } catch (err: any) {
      this.unreachableUntil.set(key, Date.now() + UNREACHABLE_BACKOFF_MS);
      // A changed password or dropped role never recovers in this pool; start fresh next time.
      await this.dropPool(key);
      throw refuse(`connection failed (${err?.code ?? err?.message ?? 'unknown error'})`);
    }
    this.unreachableUntil.delete(key);

    if (!this.verifiedPools.has(key)) {
      try {
        await this.assertSessionIdentity(client, credentials);
        this.verifiedPools.add(key);
      } catch (err: any) {
        client.release(true);
        await this.dropPool(key);
        throw refuse(err?.code ? `identity check failed (${err.code})` : String(err?.message ?? 'identity check failed'));
      }
    }
    return client;
  }

  /**
   * Executes a callback with a client connected to the project's own database.
   * Query errors inside `fn` propagate normally.
   */
  async withClient<T>(
    credentials: ProjectDbCredentials,
    fn: (client: PoolClient) => Promise<T>,
  ): Promise<T> {
    const client = await this.acquireClient(credentials);
    let broken = false;
    try {
      return await fn(client);
    } catch (err) {
      // Connection-level failures make the client unusable; do not return it to the pool.
      broken = isConnectionError(err);
      throw err;
    } finally {
      client.release(broken);
    }
  }

  /**
   * Executes a callback inside an explicit PostgreSQL transaction with
   * transaction-scoped JWT/tenant claims (`set_config(..., true)`) and
   * unprivileged runtime role switching (`SET LOCAL ROLE`).
   *
   * Every statement in the transaction is limited by `statement_timeout` (transaction-local,
   * see tenantStatementTimeoutMs), so one API request cannot keep a project connection busy.
   *
   * For anon and authenticated callers the restricted role is mandatory: if it cannot be
   * applied the transaction is rolled back and the request fails with 503. It never continues
   * with the project's owner role.
   */
  async withTenantTransaction<T>(
    credentials: ProjectDbCredentials,
    projectRef: string,
    context: TenantExecutionContext,
    fn: (client: PoolClient) => Promise<T>,
  ): Promise<T> {
    return this.withClient(credentials, async (client) => {
      await client.query('BEGIN');
      try {
        const claimsPayload = JSON.stringify({
          sub: context.userId ?? null,
          tenant_id: context.tenantId ?? null,
          role: context.tenantRole ?? context.apiRole,
          api_role: context.apiRole,
          ...(context.claims ?? {}),
        });

        await client.query(
          `SELECT
            set_config('request.jwt.claim.sub', $1, true),
            set_config('request.jwt.claim.tenant_id', $2, true),
            set_config('request.jwt.claim.role', $3, true),
            set_config('request.jwt.claim.api_role', $4, true),
            set_config('request.jwt.claims', $5, true),
            set_config('statement_timeout', $6, true)`,
          [
            context.userId ?? '',
            context.tenantId ?? '',
            context.tenantRole ?? context.apiRole,
            context.apiRole,
            claimsPayload,
            String(tenantStatementTimeoutMs()),
          ],
        );

        if (context.apiRole !== 'service_role') {
          await this.applyRestrictedRole(client, projectRef, context.apiRole);
        }

        const result = await fn(client);
        await client.query('COMMIT');
        return result;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      }
    });
  }

  /**
   * Confirms a project's database can serve requests the way the API will use it: the stored
   * credentials log in to the project's own database as the project's own role (not a superuser,
   * cannot create roles), and that role can switch to the project's anon and authenticated
   * roles. Used before a project is marked ACTIVE. Throws 503 PROJECT_DATABASE_UNAVAILABLE.
   */
  async verifyProjectDatabase(credentials: ProjectDbCredentials, projectRef: string): Promise<void> {
    const isolated = await this.openIsolatedClient(credentials, {
      applicationName: 'skynode-provisioning-check',
      connectTimeoutMs: 10_000,
    });
    try {
      for (const apiRole of ['anon', 'authenticated'] as const) {
        await isolated.client.query('BEGIN');
        try {
          await this.applyRestrictedRole(isolated.client, projectRef, apiRole, { projectRolesOnly: true });
        } finally {
          await isolated.client.query('ROLLBACK').catch(() => {});
        }
      }
    } finally {
      await isolated.close();
    }
  }

  /**
   * Switches the transaction to the project's anon/authenticated role (or the cluster-wide role
   * of the same name), then confirms it took effect. Throws 503 if neither can be applied.
   */
  private async applyRestrictedRole(
    client: Pick<ClientBase, 'query'>,
    projectRef: string,
    apiRole: 'anon' | 'authenticated',
    options: { projectRolesOnly?: boolean } = {},
  ): Promise<void> {
    const safeRef = projectRef.replace(/[^a-zA-Z0-9_]/g, '');
    const projectRole = apiRole === 'authenticated' ? `proj_${safeRef}_authenticated` : `proj_${safeRef}_anon`;
    const candidateRoles = options.projectRolesOnly ? [projectRole] : [projectRole, apiRole];

    let switchedTo: string | null = null;
    for (const roleName of candidateRoles) {
      if (!/^[a-zA-Z0-9_]+$/.test(roleName)) continue;
      await client.query('SAVEPOINT skynode_role_sp');
      try {
        await client.query(`SET LOCAL ROLE "${roleName}"`);
        await client.query('RELEASE SAVEPOINT skynode_role_sp');
        switchedTo = roleName;
        break;
      } catch {
        await client.query('ROLLBACK TO SAVEPOINT skynode_role_sp');
      }
    }

    if (!switchedTo) {
      this.logger.warn(`Refused ${apiRole} request for ${projectRef}: no restricted role could be applied`);
      throw projectDatabaseUnavailable();
    }

    const { rows } = await client.query('SELECT current_user AS usr');
    if (rows[0]?.usr !== switchedTo) {
      this.logger.warn(`Refused ${apiRole} request for ${projectRef}: role switch to ${switchedTo} did not take effect`);
      throw projectDatabaseUnavailable();
    }
  }

  /**
   * Closes all active connection pools on shutdown.
   */
  async onModuleDestroy() {
    this.logger.log(`Closing ${this.pools.size} project connection pools`);
    for (const [key, pool] of this.pools.entries()) {
      try {
        await pool.end();
      } catch (err: any) {
        this.logger.warn(`Error closing pool ${key}: ${err.message}`);
      }
    }
    this.pools.clear();
    this.verifiedPools.clear();
  }
}

/** Errors that mean the connection itself is gone (as opposed to an SQL error). */
function isConnectionError(err: unknown): boolean {
  const e = err as { code?: string; message?: string } | undefined;
  if (!e) return false;
  if (e.code && /^(08|57P0)/.test(e.code)) return true; // connection exception, admin/crash shutdown
  return ['ECONNRESET', 'EPIPE', 'ETIMEDOUT'].includes(e.code ?? '') || /Connection terminated/i.test(e.message ?? '');
}
