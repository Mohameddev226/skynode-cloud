import { Injectable, Logger, InternalServerErrorException, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Client, Pool, PoolClient } from 'pg';
import { randomBytes } from 'crypto';
import { ensureProjectDataPlaneSchema } from './project-schema.initializer';
import { ProjectConnectionManager, ProjectDbCredentials } from '../../database-studio/project-connection.manager';

export interface ProvisionResult {
  ref: string;
  dbHost: string;
  dbPort: number;
  dbName: string;
  dbUser: string;
  dbPasswordPlain: string;
}

/** Error code returned when a new project's database could not be created and verified. */
export const PROJECT_PROVISIONING_FAILED = 'PROJECT_PROVISIONING_FAILED';

const DEFAULT_PROVISIONER_URL = 'postgresql://skynode:skynode@localhost:5432/postgres';

@Injectable()
export class DatabaseProvisionerService {
  private readonly logger = new Logger(DatabaseProvisionerService.name);
  private provisionerPool: Pool;
  /** Checks new project databases exactly the way request handling will connect to them. */
  private readonly verifier: ProjectConnectionManager;

  constructor(private readonly config: ConfigService) {
    const connectionString = this.provisionerUrl();

    // Connect to maintenance DB
    const isMainSsl =
      connectionString.includes('render.com') || connectionString.includes('sslmode=require');
    this.provisionerPool = new Pool({
      connectionString,
      ssl: isMainSsl ? { rejectUnauthorized: false } : undefined,
      max: 5,
      idleTimeoutMillis: 10000,
      // Without this a database that stops answering would hang project creation forever.
      connectionTimeoutMillis: 10000,
    });
    this.verifier = new ProjectConnectionManager(config);
  }

  private provisionerUrl(): string {
    return (
      this.config.get<string>('PROVISIONER_DATABASE_URL') ||
      this.config.get<string>('DATABASE_URL') ||
      DEFAULT_PROVISIONER_URL
    );
  }

  /**
   * Generates a 12-character unique project reference string.
   * Format: 'p' followed by 11 lowercase alphanumeric characters.
   */
  generateProjectRef(): string {
    const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
    const bytes = randomBytes(11);
    let ref = 'p';
    for (let i = 0; i < 11; i++) {
      const byte = bytes[i] ?? 0;
      ref += chars[byte % chars.length];
    }
    return ref;
  }

  /**
   * Generates a secure random database password.
   */
  generateSecurePassword(length = 32): string {
    return randomBytes(length).toString('base64url').slice(0, length);
  }

  /** Host and port stored for new projects (DB_HOST/DB_PORT, else the provisioner URL's). */
  private projectEndpoint(): { host: string; port: number } {
    let host = this.config.get<string>('DB_HOST');
    let port = parseInt(this.config.get<string>('DB_PORT', '5432'), 10);
    if (!host) {
      try {
        const parsed = new URL(this.provisionerUrl());
        host = parsed.hostname;
        port = parsed.port ? parseInt(parsed.port, 10) : 5432;
      } catch {
        host = 'localhost';
      }
    }
    return { host, port };
  }

  /**
   * Checks that a project's database can serve requests: the stored credentials log in to the
   * project's own database as the project's own unprivileged role, and that role can switch to
   * the project's anon and authenticated roles. Throws 503 otherwise.
   */
  async verifyProjectDatabase(credentials: ProjectDbCredentials, ref: string): Promise<void> {
    await this.verifier.verifyProjectDatabase(credentials, ref);
  }

  /**
   * Creates a dedicated PostgreSQL database and roles for a new project and verifies them.
   *
   * Either everything succeeds and the database is verified usable, or this throws 503
   * PROJECT_PROVISIONING_FAILED after removing whatever it created. It never returns
   * credentials for a database that does not work, so a project can't be saved as ACTIVE
   * without one (there is no shared-database fallback).
   */
  async provision(ref: string): Promise<ProvisionResult> {
    if (!/^[a-z0-9]{1,40}$/.test(ref)) {
      throw new InternalServerErrorException('Invalid project reference');
    }
    const dbName = `skynode_proj_${ref}`;
    const adminRole = `proj_${ref}_admin`;
    const authRole = `proj_${ref}_authenticated`;
    const anonRole = `proj_${ref}_anon`;
    const password = this.generateSecurePassword();
    if (!/^[A-Za-z0-9_-]+$/.test(password)) {
      throw new InternalServerErrorException('Generated password has an unexpected format');
    }
    const { host, port } = this.projectEndpoint();

    this.logger.log(`Provisioning database ${dbName} for project ref: ${ref}`);

    const created = { roles: [] as string[], database: false };
    try {
      await this.createRolesAndDatabase(dbName, [
        { name: adminRole, login: true, password },
        { name: authRole, login: false },
        { name: anonRole, login: false },
      ], created);
      await this.initializeProjectDatabase(ref, dbName, adminRole, authRole, anonRole);
      await this.verifier.verifyProjectDatabase(
        { host, port, database: dbName, user: adminRole, password },
        ref,
      );
    } catch (err: any) {
      const reason = err?.response?.error ?? err?.code ?? err?.message ?? 'unknown error';
      this.logger.error(`Provisioning ${dbName} failed (${reason}: ${err?.message ?? ''}); removing partial resources`);
      await this.removePartialProvision(dbName, created);
      throw new ServiceUnavailableException({
        message: 'The project database could not be created, so the project was not created. Please try again later.',
        error: PROJECT_PROVISIONING_FAILED,
      });
    }

    this.logger.log(`Provisioned and verified database ${dbName} for project ${ref}`);
    return {
      ref,
      dbHost: host,
      dbPort: port,
      dbName,
      dbUser: adminRole,
      dbPasswordPlain: password,
    };
  }

  /**
   * Creates the project's roles and database (owned by the admin role) and closes the database
   * to other roles: CONNECT and TEMPORARY are revoked from PUBLIC so another project's role
   * cannot connect to it. Records what it created so a failure can be undone.
   */
  private async createRolesAndDatabase(
    dbName: string,
    roles: Array<{ name: string; login: boolean; password?: string }>,
    created: { roles: string[]; database: boolean },
  ): Promise<void> {
    const adminRole = roles[0]!.name;
    let client: PoolClient | undefined;
    try {
      client = await this.provisionerPool.connect();

      for (const role of roles) {
        const exists = await client.query('SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = $1', [role.name]);
        if (exists.rowCount) {
          // Refs are random and new; an existing role means a collision or leftovers. Never reuse it.
          throw new Error(`role ${role.name} already exists`);
        }
        await client.query(
          role.login
            ? `CREATE ROLE "${role.name}" WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD '${role.password}'`
            : `CREATE ROLE "${role.name}" NOLOGIN`,
        );
        created.roles.push(role.name);
      }

      // Lets the provisioner create the database owned by the admin role and manage its objects.
      await client
        .query(`GRANT "${adminRole}" TO CURRENT_USER`)
        .catch((err: any) => this.logger.debug(`GRANT ${adminRole} TO CURRENT_USER: ${err.message}`));

      const existingDb = await client.query('SELECT 1 FROM pg_catalog.pg_database WHERE datname = $1', [dbName]);
      if (existingDb.rowCount) {
        throw new Error(`database ${dbName} already exists`);
      }
      try {
        await client.query(`CREATE DATABASE "${dbName}" OWNER "${adminRole}"`);
      } catch {
        await client.query(`CREATE DATABASE "${dbName}"`);
      }
      created.database = true;
      this.logger.log(`Created database: ${dbName}`);

      await client.query(`GRANT ALL PRIVILEGES ON DATABASE "${dbName}" TO "${adminRole}"`);
      await client.query(`REVOKE CONNECT, TEMPORARY ON DATABASE "${dbName}" FROM PUBLIC`);
      await client.query(`GRANT CONNECT ON DATABASE "${dbName}" TO CURRENT_USER`);
    } finally {
      client?.release();
    }
  }

  /** Connects to the new database as the provisioner and creates schemas, grants and the data plane. */
  private async initializeProjectDatabase(
    ref: string,
    dbName: string,
    adminRole: string,
    authRole: string,
    anonRole: string,
  ): Promise<void> {
    const projectConnUrl = new URL(this.provisionerUrl());
    projectConnUrl.pathname = `/${dbName}`;
    const isSsl = projectConnUrl.href.includes('render.com') || projectConnUrl.href.includes('sslmode=require');

    const projectDbClient = new Client({
      connectionString: projectConnUrl.toString(),
      ssl: isSsl ? { rejectUnauthorized: false } : undefined,
      connectionTimeoutMillis: 10_000,
    });
    projectDbClient.on('error', (err) => this.logger.debug(`Provisioning connection to ${dbName}: ${err.message}`));
    try {
      await projectDbClient.connect();

      // Enable extensions if allowed
      try {
        await projectDbClient.query(`CREATE EXTENSION IF NOT EXISTS "uuid-ossp";`);
        await projectDbClient.query(`CREATE EXTENSION IF NOT EXISTS "pgcrypto";`);
      } catch (extErr: any) {
        this.logger.warn(`Could not enable extensions in ${dbName}: ${extErr.message}`);
      }

      // Create isolated schemas
      await projectDbClient.query(`CREATE SCHEMA IF NOT EXISTS "public";`);
      await projectDbClient.query(`CREATE SCHEMA IF NOT EXISTS "auth";`);
      await projectDbClient.query(`CREATE SCHEMA IF NOT EXISTS "storage";`);

      // Grant permissions to admin role
      await projectDbClient.query(`
        GRANT ALL PRIVILEGES ON SCHEMA public, auth, storage TO "${adminRole}";
        ALTER DEFAULT PRIVILEGES IN SCHEMA public, auth, storage GRANT ALL ON TABLES TO "${adminRole}";
        ALTER DEFAULT PRIVILEGES IN SCHEMA public, auth, storage GRANT ALL ON SEQUENCES TO "${adminRole}";
      `);

      // Initialize universal multi-tenant data plane tables, RLS helper functions, and runtime grants
      await ensureProjectDataPlaneSchema(projectDbClient, {
        ref,
        adminRole,
        authRole,
        anonRole,
        logger: this.logger,
      });

      this.logger.log(`Initialized schemas, multi-tenant primitives & roles for project ${ref}`);
    } finally {
      await projectDbClient.end().catch(() => {});
    }
  }

  /** Undoes a failed provision: drops only the database and roles this attempt created. */
  private async removePartialProvision(
    dbName: string,
    created: { roles: string[]; database: boolean },
  ): Promise<void> {
    if (!created.database && created.roles.length === 0) return;
    let client: PoolClient | undefined;
    try {
      client = await this.provisionerPool.connect();
      if (created.database) {
        try {
          await client.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
        } catch {
          await client.query(`DROP DATABASE IF EXISTS "${dbName}"`);
        }
      }
      for (const role of [...created.roles].reverse()) {
        await client.query(`DROP ROLE IF EXISTS "${role}"`);
      }
    } catch (err: any) {
      this.logger.error(
        `Could not remove partial resources for ${dbName} (${err.message}); remove database ${dbName} ` +
          `and roles ${created.roles.join(', ')} manually`,
      );
    } finally {
      client?.release();
    }
  }

  /**
   * Tears down a project database and its dedicated roles.
   */
  async teardown(ref: string): Promise<void> {
    const dbName = `skynode_proj_${ref}`;
    const adminRole = `proj_${ref}_admin`;
    const authRole = `proj_${ref}_authenticated`;
    const anonRole = `proj_${ref}_anon`;

    this.logger.log(`Tearing down database ${dbName} and roles`);

    let client;
    try {
      client = await this.provisionerPool.connect();

      // Terminate any active connections to the project database
      try {
        await client.query(`
          SELECT pg_terminate_backend(pid)
          FROM pg_stat_activity
          WHERE datname = $1 AND pid <> pg_backend_pid();
        `, [dbName]);
      } catch (termErr: any) {
        this.logger.warn(`Connection termination notice: ${termErr.message}`);
      }

      // Drop database with FORCE if supported, fallback to standard drop
      try {
        await client.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE);`);
      } catch {
        await client.query(`DROP DATABASE IF EXISTS "${dbName}";`);
      }

      // Drop roles safely
      for (const role of [adminRole, authRole, anonRole]) {
        try {
          await client.query(`DROP OWNED BY "${role}" CASCADE;`);
        } catch {}
        try {
          await client.query(`DROP ROLE IF EXISTS "${role}";`);
        } catch (roleErr: any) {
          this.logger.warn(`Role drop notice for ${role}: ${roleErr.message}`);
        }
      }

      this.logger.log(`Successfully torn down database and roles for project ${ref}`);
    } catch (err: any) {
      this.logger.error(`Failed to teardown database ${dbName}: ${err.message}`);
      throw new InternalServerErrorException(`Failed to delete database: ${err.message}`);
    } finally {
      if (client) client.release();
    }
  }
}
