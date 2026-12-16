import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Client } from 'pg';
import {
  IsolatedProjectClient,
  ProjectConnectionManager,
  ProjectDbCredentials,
} from '../project-connection.manager';
import { CappedQueryLimits, CappedQueryOutcome, CappedSimpleQuery } from './capped-query';
import { BUILTIN_PG_TYPES, convertPgTextValue } from './pg-types';
import {
  SqlStatementSpan,
  offsetToLineColumn,
  parseCommandTag,
  pgPositionToOffset,
  previewSql,
  splitSqlStatements,
  statementIndexAtOffset,
} from './sql-text.util';
import {
  SqlEditorErrorDetails,
  SqlEditorExecutionResult,
  SqlEditorMetadata,
  SqlEditorMetadataRelation,
  SqlEditorNotice,
  SqlEditorRoleInfo,
  SqlEditorRoleMode,
  SqlEditorStatementInfo,
  SqlEditorStatementResult,
  SqlEditorTarget,
} from './sql-editor.types';

export interface SqlEditorSettings {
  /** Server-side statement_timeout, and the whole-script limit enforced by the watchdog. */
  statementTimeoutMs: number;
  lockTimeoutMs: number;
  /** Extra time after the limit before the watchdog cancels the backend itself. */
  watchdogGraceMs: number;
  maxRowsPerResult: number;
  maxRetainedChars: number;
  maxScannedRows: number;
  maxScannedChars: number;
  maxConcurrentPerProject: number;
  maxConcurrentGlobal: number;
  maxNotices: number;
}

function readInt(config: ConfigService, key: string, fallback: number, min: number, max: number): number {
  const raw = config.get<string | number>(key);
  const parsed = typeof raw === 'number' ? raw : parseInt(String(raw ?? ''), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

export function resolveSqlEditorSettings(config: ConfigService): SqlEditorSettings {
  const statementTimeoutMs = readInt(config, 'SQL_EDITOR_STATEMENT_TIMEOUT_MS', 15_000, 1_000, 120_000);
  return {
    statementTimeoutMs,
    lockTimeoutMs: readInt(config, 'SQL_EDITOR_LOCK_TIMEOUT_MS', 5_000, 100, statementTimeoutMs),
    watchdogGraceMs: 2_000,
    maxRowsPerResult: readInt(config, 'SQL_EDITOR_MAX_ROWS', 5_000, 1, 50_000),
    maxRetainedChars: readInt(config, 'SQL_EDITOR_MAX_RESULT_CHARS', 2_000_000, 10_000, 20_000_000),
    maxScannedRows: 1_000_000,
    maxScannedChars: 100_000_000,
    maxConcurrentPerProject: readInt(config, 'SQL_EDITOR_MAX_CONCURRENT_PER_PROJECT', 2, 1, 20),
    maxConcurrentGlobal: readInt(config, 'SQL_EDITOR_MAX_CONCURRENT', 10, 1, 200),
    maxNotices: 100,
  };
}

const TRANSACTION_CONTROL = new Set([
  'BEGIN',
  'START TRANSACTION',
  'COMMIT',
  'ROLLBACK',
  'SAVEPOINT',
  'RELEASE',
  'PREPARE TRANSACTION',
  'COMMIT PREPARED',
  'ROLLBACK PREPARED',
]);

const RELATION_KINDS: Record<string, SqlEditorMetadataRelation['kind']> = {
  r: 'table',
  p: 'partitioned_table',
  v: 'view',
  m: 'materialized_view',
  f: 'foreign_table',
};

const MAX_METADATA_RELATIONS = 1000;

const truncate = (value: unknown, max = 2000): string | null => {
  if (value === undefined || value === null || value === '') return null;
  const text = String(value);
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};

const formatSeconds = (ms: number) => `${Number((ms / 1000).toFixed(1))} s`;

interface RunContext {
  sql: string;
  spans: SqlStatementSpan[];
  role: SqlEditorRoleInfo;
  timedOut: boolean;
  executionTimeMs: number;
}

/**
 * Runs SQL editor scripts against a project's own database.
 *
 * Isolation and safety:
 * - Every run uses a new, unpooled connection from ProjectConnectionManager.openIsolatedClient,
 *   which never falls back to the platform database and verifies the session is the
 *   project's database and (unprivileged) role. Session state cannot leak into the shared
 *   pools, and the connection is always closed afterwards.
 * - statement_timeout and lock_timeout are set for the session; a watchdog also cancels,
 *   then terminates, the backend if the whole script runs past the limit (a script can
 *   change its own statement_timeout, and PostgreSQL 13+ applies it per statement).
 * - Rows are streamed and capped (CappedSimpleQuery); oversized results are cancelled.
 * - Concurrent runs are limited per project and per API instance.
 * - "Run as anon/authenticated" switches role with SET ROLE and fails closed. It is a way to
 *   test RLS policies, not a security boundary: the owner can RESET ROLE in their own script.
 */
@Injectable()
export class SqlEditorService {
  private readonly logger = new Logger(SqlEditorService.name);
  private readonly settings: SqlEditorSettings;
  private readonly runningPerProject = new Map<string, number>();
  private runningTotal = 0;

  constructor(
    private readonly connections: ProjectConnectionManager,
    config: ConfigService,
  ) {
    this.settings = resolveSqlEditorSettings(config);
  }

  get limits() {
    return {
      statementTimeoutMs: this.settings.statementTimeoutMs,
      maxRowsPerResult: this.settings.maxRowsPerResult,
    };
  }

  async execute(
    target: SqlEditorTarget,
    sql: string,
    mode: SqlEditorRoleMode = 'owner',
  ): Promise<SqlEditorExecutionResult> {
    if (typeof sql !== 'string' || sql.trim() === '') {
      throw new BadRequestException('SQL query cannot be empty');
    }

    const spans = splitSqlStatements(sql);
    if (spans.length === 0) {
      return this.buildResult({
        outcome: { results: [], error: null, copyInRejected: false, budgetExceeded: false },
        sql,
        spans,
        role: { mode, name: null, rlsApplies: mode !== 'owner' },
        typeNames: new Map(),
        executionTimeMs: 0,
        connectTimeMs: 0,
        notices: [],
        warnings: ['The script only contains comments, so nothing was run.'],
      });
    }

    const release = this.acquireSlot(target.credentials.database);
    try {
      return await this.run(target, sql, spans, mode);
    } finally {
      release();
    }
  }

  async getMetadata(target: SqlEditorTarget): Promise<SqlEditorMetadata> {
    const release = this.acquireSlot(target.credentials.database);
    try {
      const session = await this.connections.openIsolatedClient(target.credentials, {
        applicationName: 'skynode-sql-editor-metadata',
      });
      try {
        await session.client.query('SET statement_timeout = 10000');
        const schemaRows = await session.client.query(
          `SELECT n.nspname AS name
             FROM pg_catalog.pg_namespace n
            WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
              AND n.nspname NOT LIKE 'pg\\_%'
            ORDER BY (n.nspname = 'public') DESC, n.nspname`,
        );
        const relationRows = await session.client.query(
          `SELECT n.nspname AS schema, c.relname AS name, c.relkind::text AS kind,
                  COALESCE((
                    SELECT json_agg(json_build_object(
                             'name', a.attname,
                             'type', pg_catalog.format_type(a.atttypid, a.atttypmod)
                           ) ORDER BY a.attnum)
                      FROM pg_catalog.pg_attribute a
                     WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
                  ), '[]'::json) AS columns
             FROM pg_catalog.pg_class c
             JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
            WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f')
              AND n.nspname NOT IN ('pg_catalog', 'information_schema')
              AND n.nspname NOT LIKE 'pg\\_%'
            ORDER BY (n.nspname = 'public') DESC, n.nspname, c.relname
            LIMIT ${MAX_METADATA_RELATIONS + 1}`,
        );
        const relations = relationRows.rows.slice(0, MAX_METADATA_RELATIONS).map((row) => ({
          schema: String(row.schema),
          name: String(row.name),
          kind: RELATION_KINDS[row.kind] ?? 'table',
          columns: Array.isArray(row.columns)
            ? row.columns.map((col: { name: unknown; type: unknown }) => ({
                name: String(col.name),
                type: String(col.type),
              }))
            : [],
        }));
        return {
          schemas: schemaRows.rows.map((row) => String(row.name)),
          relations,
          truncated: relationRows.rows.length > MAX_METADATA_RELATIONS,
        };
      } finally {
        await session.close();
      }
    } finally {
      release();
    }
  }

  // ── Execution ────────────────────────────────────────────────────────────

  private async run(
    target: SqlEditorTarget,
    sql: string,
    spans: SqlStatementSpan[],
    mode: SqlEditorRoleMode,
  ): Promise<SqlEditorExecutionResult> {
    const s = this.settings;
    const connectStarted = Date.now();
    const session = await this.connections.openIsolatedClient(target.credentials, {
      applicationName: 'skynode-sql-editor',
    });
    const { client } = session;

    try {
      try {
        await client.query(
          `SET statement_timeout = ${s.statementTimeoutMs}; ` +
            `SET lock_timeout = ${s.lockTimeoutMs}; ` +
            `SET idle_in_transaction_session_timeout = ${s.statementTimeoutMs + s.watchdogGraceMs + 10_000}`,
        );
      } catch (err: any) {
        this.logger.warn(`SQL editor session setup failed: ${err?.message}`);
        throw new ServiceUnavailableException(
          "Could not prepare a session on the project's database. No query was run.",
        );
      }
      const role = await this.applyRole(client, target, mode, session.sessionUser);
      const connectTimeMs = Date.now() - connectStarted;

      const notices: SqlEditorNotice[] = [];
      let droppedNotices = 0;
      const onNotice = (msg: any) => {
        if (notices.length >= s.maxNotices) {
          droppedNotices++;
          return;
        }
        notices.push({
          severity: String(msg?.severity ?? 'NOTICE'),
          message: truncate(msg?.message) ?? '',
          ...(msg?.code ? { code: String(msg.code) } : {}),
          ...(msg?.detail ? { detail: truncate(msg.detail) ?? undefined } : {}),
          ...(msg?.hint ? { hint: truncate(msg.hint) ?? undefined } : {}),
        });
      };

      const limits: CappedQueryLimits = {
        maxRowsPerResult: s.maxRowsPerResult,
        maxRetainedChars: s.maxRetainedChars,
        maxScannedRows: s.maxScannedRows,
        maxScannedChars: s.maxScannedChars,
      };
      const query = new CappedSimpleQuery(sql, limits, () => {
        void this.signalBackend(target.credentials, session.backendPid, 'cancel');
      });
      let timedOut = false;
      const watchdog = this.startWatchdog(target.credentials, session, () => {
        timedOut = true;
      });

      client.on('notice', onNotice);
      const started = performance.now();
      let outcome: CappedQueryOutcome;
      try {
        client.query(query);
        outcome = await query.done;
      } finally {
        watchdog.stop();
        client.off('notice', onNotice);
      }
      const executionTimeMs = Math.round((performance.now() - started) * 10) / 10;

      if (outcome.error) {
        throw this.toSqlException(outcome, { sql, spans, role, timedOut, executionTimeMs });
      }

      const warnings: string[] = [];
      const txStatus = client.getTransactionStatus();
      if (txStatus === 'T' || txStatus === 'E') {
        warnings.push(
          'The script left a transaction open (BEGIN without COMMIT or ROLLBACK). ' +
            'It was rolled back when the session closed.',
        );
      }
      if (droppedNotices > 0) {
        warnings.push(`${droppedNotices} more notices were not shown.`);
      }
      const typeNames = await this.resolveTypeNames(client, outcome, txStatus);

      return this.buildResult({
        outcome,
        sql,
        spans,
        role,
        typeNames,
        executionTimeMs,
        connectTimeMs,
        notices,
        warnings,
      });
    } finally {
      await session.close();
    }
  }

  /**
   * Switches the session to the project's anon/authenticated role and sets the same
   * request claims the REST API sets for anonymous / no-user requests. Fails closed: if
   * the switch fails, nothing runs.
   */
  private async applyRole(
    client: Client,
    target: SqlEditorTarget,
    mode: SqlEditorRoleMode,
    sessionUser: string,
  ): Promise<SqlEditorRoleInfo> {
    if (mode === 'owner') return { mode, name: sessionUser, rlsApplies: false };

    const safeRef = (target.projectRef ?? '').replace(/[^a-zA-Z0-9_]/g, '');
    const candidates = [safeRef ? `proj_${safeRef}_${mode}` : null, mode].filter(
      (name): name is string => !!name && /^[a-zA-Z0-9_]+$/.test(name),
    );

    const failed = () =>
      new BadRequestException({
        message: `Could not switch to the ${mode} role for this project, so the query was not run.`,
        error: 'ROLE_SWITCH_FAILED',
      });

    for (const roleName of candidates) {
      try {
        await client.query(`SET ROLE "${roleName}"`);
      } catch {
        continue; // Role missing or not granted to the project role: try the next one.
      }
      try {
        const { rows } = await client.query('SELECT current_user AS role');
        if (rows[0]?.role !== roleName) throw new Error(`current_user is ${rows[0]?.role}`);
        await client.query(
          `SELECT set_config('request.jwt.claim.sub', '', false),
                  set_config('request.jwt.claim.tenant_id', '', false),
                  set_config('request.jwt.claim.role', $1, false),
                  set_config('request.jwt.claim.api_role', $1, false),
                  set_config('request.jwt.claims', $2, false)`,
          [mode, JSON.stringify({ sub: null, tenant_id: null, role: mode, api_role: mode })],
        );
      } catch (err: any) {
        this.logger.warn(`SQL editor role switch to ${roleName} could not be verified: ${err?.message}`);
        throw failed();
      }
      return { mode, name: roleName, rlsApplies: true };
    }

    throw failed();
  }

  private startWatchdog(
    credentials: ProjectDbCredentials,
    session: IsolatedProjectClient,
    onTimeout: () => void,
  ): { stop(): void } {
    const deadline = this.settings.statementTimeoutMs + this.settings.watchdogGraceMs;
    const timers = [
      setTimeout(() => {
        onTimeout();
        void this.signalBackend(credentials, session.backendPid, 'cancel');
      }, deadline),
      setTimeout(() => void this.signalBackend(credentials, session.backendPid, 'terminate'), deadline + 3_000),
      setTimeout(() => session.destroy(), deadline + 6_000),
    ];
    return { stop: () => timers.forEach((timer) => clearTimeout(timer)) };
  }

  /** Cancels or terminates a backend from a second connection with the same project role. */
  private async signalBackend(
    credentials: ProjectDbCredentials,
    pid: number,
    kind: 'cancel' | 'terminate',
  ): Promise<void> {
    let control: IsolatedProjectClient | null = null;
    try {
      control = await this.connections.openIsolatedClient(credentials, {
        applicationName: 'skynode-sql-editor-control',
        connectTimeoutMs: 3_000,
      });
      const fn = kind === 'cancel' ? 'pg_cancel_backend' : 'pg_terminate_backend';
      await control.client.query(`SELECT pg_catalog.${fn}($1::int)`, [pid]);
    } catch (err: any) {
      this.logger.warn(`Could not ${kind} SQL editor backend ${pid}: ${err?.message}`);
    } finally {
      await control?.close();
    }
  }

  private acquireSlot(projectKey: string): () => void {
    const current = this.runningPerProject.get(projectKey) ?? 0;
    if (current >= this.settings.maxConcurrentPerProject) {
      throw new HttpException(
        {
          message: `This project already has ${current} SQL ${current === 1 ? 'query' : 'queries'} running. Wait for ${current === 1 ? 'it' : 'them'} to finish and try again.`,
          error: 'Too Many Requests',
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    if (this.runningTotal >= this.settings.maxConcurrentGlobal) {
      throw new HttpException(
        { message: 'The SQL editor is busy. Try again in a few seconds.', error: 'Too Many Requests' },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    this.runningPerProject.set(projectKey, current + 1);
    this.runningTotal++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const remaining = (this.runningPerProject.get(projectKey) ?? 1) - 1;
      if (remaining <= 0) this.runningPerProject.delete(projectKey);
      else this.runningPerProject.set(projectKey, remaining);
      this.runningTotal--;
    };
  }

  // ── Results ──────────────────────────────────────────────────────────────

  private async resolveTypeNames(
    client: Client,
    outcome: CappedQueryOutcome,
    txStatus: string | null,
  ): Promise<Map<number, string>> {
    const unknown = new Set<number>();
    for (const result of outcome.results) {
      for (const field of result.fields ?? []) {
        if (!BUILTIN_PG_TYPES[field.dataTypeID]) unknown.add(field.dataTypeID);
      }
    }
    const names = new Map<number, string>();
    if (unknown.size === 0 || txStatus === 'E') return names;
    try {
      const { rows } = await client.query(
        `SELECT t.oid::int AS oid, pg_catalog.format_type(t.oid, NULL) AS name
           FROM pg_catalog.pg_type t
          WHERE t.oid = ANY($1::oid[])`,
        [Array.from(unknown).slice(0, 500)],
      );
      for (const row of rows) names.set(Number(row.oid), String(row.name));
    } catch {
      // Labels fall back to the OID.
    }
    return names;
  }

  private statementInfo(sql: string, spans: SqlStatementSpan[], index: number | null): SqlEditorStatementInfo | null {
    const span = index === null ? undefined : spans[index];
    if (index === null || !span) return null;
    return {
      index,
      line: offsetToLineColumn(sql, span.start).line,
      endLine: offsetToLineColumn(sql, Math.max(span.start, span.end - 1)).line,
      preview: previewSql(sql.slice(span.start, span.end)),
    };
  }

  private buildResult(input: {
    outcome: CappedQueryOutcome;
    sql: string;
    spans: SqlStatementSpan[];
    role: SqlEditorRoleInfo;
    typeNames: Map<number, string>;
    executionTimeMs: number;
    connectTimeMs: number;
    notices: SqlEditorNotice[];
    warnings: string[];
  }): SqlEditorExecutionResult {
    const { outcome, sql, spans, typeNames } = input;
    const typeName = (oid: number) => BUILTIN_PG_TYPES[oid] ?? typeNames.get(oid) ?? `oid:${oid}`;

    const results: SqlEditorStatementResult[] = outcome.results.map((raw, index) => {
      const { command, rowCount } = parseCommandTag(raw.commandTag);
      const fields = raw.fields ?? [];
      return {
        index,
        command,
        commandTag: raw.commandTag,
        rowCount: rowCount ?? (raw.fields ? raw.receivedRows : null),
        columns: fields.map((f) => ({ name: f.name, dataTypeId: f.dataTypeID, type: typeName(f.dataTypeID) })),
        rows: raw.rows.map((row) => row.map((value, c) => convertPgTextValue(fields[c]?.dataTypeID ?? 25, value))),
        returnedRows: raw.receivedRows,
        truncated: raw.truncated,
        ...(raw.copyOutput ? { copyOutput: true } : {}),
        statement: this.statementInfo(sql, spans, index),
      };
    });

    // Legacy fields: the last statement that returned rows, else the last statement.
    const legacy =
      [...results].reverse().find((r) => r.columns.length > 0) ?? results[results.length - 1] ?? null;
    const legacyRows = legacy
      ? legacy.rows.map((row) => {
          const obj: Record<string, unknown> = {};
          legacy.columns.forEach((col, c) => {
            obj[col.name] = row[c];
          });
          return obj;
        })
      : [];

    return {
      columns: legacy ? legacy.columns.map((c) => c.name) : [],
      rows: legacyRows,
      rowCount: legacy?.rowCount ?? legacyRows.length,
      executionTimeMs: input.executionTimeMs,
      results,
      statementCount: spans.length,
      connectTimeMs: input.connectTimeMs,
      role: input.role,
      notices: input.notices,
      warnings: input.warnings,
      limits: this.limits,
    };
  }

  private toSqlException(outcome: CappedQueryOutcome, ctx: RunContext): HttpException {
    const err = outcome.error as Record<string, any> | null;
    const isDatabaseError = !!err && typeof err.code === 'string' && typeof err.severity === 'string';
    const executed = outcome.results.length;

    if (!isDatabaseError && !ctx.timedOut) {
      this.logger.warn(`SQL editor connection lost: ${err?.message ?? err}`);
      return new ServiceUnavailableException(
        "Lost the connection to the project's database while the query was running. " +
          'Any open transaction was rolled back.',
      );
    }

    const code: string | null = isDatabaseError ? err!.code : '57014';
    const pgMessage: string = isDatabaseError ? String(err!.message) : 'canceling statement due to user request';

    let reason: string | null = null;
    let message = pgMessage;
    if (outcome.copyInRejected) {
      reason = 'copy_from_stdin';
      message = 'COPY ... FROM STDIN is not supported in the SQL editor. Use INSERT statements instead.';
    } else if (outcome.budgetExceeded && (code === '57014' || !isDatabaseError)) {
      reason = 'result_too_large';
      message =
        `The query was cancelled because it returned more than ${this.settings.maxScannedRows.toLocaleString('en-US')} rows ` +
        `or ${Math.round(this.settings.maxScannedChars / 1_000_000)} MB. Add a LIMIT clause.`;
    } else if (
      (ctx.timedOut && (!isDatabaseError || code === '57014' || code === '57P01')) ||
      (code === '57014' && /statement timeout/i.test(pgMessage))
    ) {
      reason = 'timeout';
      message = `The query ran longer than the ${formatSeconds(this.settings.statementTimeoutMs)} limit and was cancelled.`;
    } else if (code === '55P03' && /lock timeout/i.test(pgMessage)) {
      reason = 'lock_timeout';
      message =
        `Could not get a lock within ${formatSeconds(this.settings.lockTimeoutMs)}: ` +
        'another session is using the same table or row. Try again shortly.';
    }

    const position = isDatabaseError && err!.position ? Number(err!.position) : null;
    let line: number | null = null;
    let column: number | null = null;
    let statementIndex: number | null = null;
    if (position !== null && Number.isFinite(position)) {
      const offset = pgPositionToOffset(ctx.sql, position);
      ({ line, column } = offsetToLineColumn(ctx.sql, offset));
      statementIndex = statementIndexAtOffset(ctx.spans, offset);
    } else if (executed < ctx.spans.length) {
      statementIndex = executed;
    }

    const usedTransactionControl = outcome.results.some((r) =>
      TRANSACTION_CONTROL.has(parseCommandTag(r.commandTag).command ?? ''),
    );

    const details: SqlEditorErrorDetails = {
      code,
      severity: isDatabaseError ? String(err!.severity) : 'ERROR',
      message: pgMessage,
      reason,
      detail: isDatabaseError ? truncate(err!.detail) : null,
      hint: isDatabaseError ? truncate(err!.hint) : null,
      where: isDatabaseError ? truncate(err!.where) : null,
      internalQuery: isDatabaseError ? truncate(err!.internalQuery) : null,
      table: isDatabaseError ? truncate(err!.table, 200) : null,
      columnName: isDatabaseError ? truncate(err!.column, 200) : null,
      constraint: isDatabaseError ? truncate(err!.constraint, 200) : null,
      position: position !== null && Number.isFinite(position) ? position : null,
      line,
      column,
      statement: this.statementInfo(ctx.sql, ctx.spans, statementIndex),
      executedStatements: executed,
      rolledBack: usedTransactionControl ? null : true,
      role: ctx.role,
      executionTimeMs: ctx.executionTimeMs,
    };

    return new BadRequestException({ message, error: 'SQL_ERROR', details });
  }
}
