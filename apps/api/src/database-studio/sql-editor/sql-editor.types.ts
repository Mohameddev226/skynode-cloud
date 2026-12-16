import type { ProjectDbCredentials } from '../project-connection.manager';

/** Which database role the script runs as. */
export type SqlEditorRoleMode = 'owner' | 'anon' | 'authenticated';
export const SQL_EDITOR_ROLE_MODES: readonly SqlEditorRoleMode[] = ['owner', 'anon', 'authenticated'];

/** The project whose database a script runs against. */
export interface SqlEditorTarget {
  credentials: ProjectDbCredentials;
  /** Project ref, used for the project's anon/authenticated role names. */
  projectRef: string | null;
}

export interface SqlEditorColumn {
  name: string;
  /** PostgreSQL type OID. */
  dataTypeId: number;
  /** Short type name, e.g. int4, text, timestamptz, jsonb, int4[]. */
  type: string;
}

export interface SqlEditorStatementInfo {
  /** 0-based statement index in the script. */
  index: number;
  /** 1-based first and last line of the statement in the submitted text. */
  line: number;
  endLine: number;
  /** Single-line preview of the statement. */
  preview: string;
}

export interface SqlEditorStatementResult {
  /** 0-based index of the statement in the script. */
  index: number;
  /** Command name from PostgreSQL, e.g. SELECT, INSERT, CREATE TABLE. */
  command: string | null;
  /** Raw command tag, e.g. "INSERT 0 3". */
  commandTag: string | null;
  /** Rows returned (SELECT) or affected (INSERT/UPDATE/DELETE/MERGE), as PostgreSQL reported it. */
  rowCount: number | null;
  /** Result columns; empty when the statement returned no rows. */
  columns: SqlEditorColumn[];
  /** Rows as arrays, in column order (duplicate column names are preserved). */
  rows: unknown[][];
  /** Rows the server returned for this statement (some may not be included when truncated). */
  returnedRows: number;
  /** True when only the first rows are included. */
  truncated: boolean;
  /** True when the rows are COPY ... TO STDOUT output lines. */
  copyOutput?: boolean;
  statement: SqlEditorStatementInfo | null;
}

export interface SqlEditorNotice {
  severity: string;
  message: string;
  code?: string;
  detail?: string;
  hint?: string;
}

export interface SqlEditorRoleInfo {
  mode: SqlEditorRoleMode;
  /** Database role the script ran as. Null when nothing ran. */
  name: string | null;
  /** False for the owner role, which bypasses RLS on the tables it owns. */
  rlsApplies: boolean;
}

export interface SqlEditorExecutionResult {
  // Fields returned before the SQL editor upgrade, kept for API compatibility.
  // They describe the last statement that returned rows (or the last statement).
  columns: string[];
  rows: Record<string, unknown>[];
  rowCount: number;
  executionTimeMs: number;

  /** One entry per statement that ran, in order. */
  results: SqlEditorStatementResult[];
  /** Statements found in the script. */
  statementCount: number;
  /** Time spent connecting and preparing the session, in ms. */
  connectTimeMs: number;
  role: SqlEditorRoleInfo;
  notices: SqlEditorNotice[];
  warnings: string[];
  limits: SqlEditorLimitsInfo;
}

export interface SqlEditorLimitsInfo {
  statementTimeoutMs: number;
  maxRowsPerResult: number;
}

/** `details` of a 400 response when the script fails. */
export interface SqlEditorErrorDetails {
  /** SQLSTATE, e.g. 42P01. */
  code: string | null;
  severity: string | null;
  /** Message exactly as PostgreSQL returned it. */
  message: string;
  /** Why the editor stopped the query, when it did: timeout, result_too_large, copy_from_stdin, lock_timeout. */
  reason: string | null;
  detail: string | null;
  hint: string | null;
  where: string | null;
  internalQuery: string | null;
  table: string | null;
  /** Column named by the error (e.g. a NOT NULL violation). */
  columnName: string | null;
  constraint: string | null;
  /** PostgreSQL error position (1-based, in characters), when given. */
  position: number | null;
  /** 1-based line and column (UTF-16, as Monaco counts) of the error position. */
  line: number | null;
  column: number | null;
  /** The failing statement, when it can be identified. */
  statement: SqlEditorStatementInfo | null;
  /** Statements that completed before the failure. */
  executedStatements: number;
  /**
   * True when nothing the script did was kept (it ran as one implicit transaction, or
   * nothing completed). Null when the script used explicit transaction control, so
   * statements committed before the error may have been kept.
   */
  rolledBack: boolean | null;
  role: SqlEditorRoleInfo;
  executionTimeMs: number;
}

export interface SqlEditorMetadataRelation {
  schema: string;
  name: string;
  kind: 'table' | 'view' | 'materialized_view' | 'foreign_table' | 'partitioned_table';
  columns: Array<{ name: string; type: string }>;
}

export interface SqlEditorMetadata {
  schemas: string[];
  relations: SqlEditorMetadataRelation[];
  /** True when the relation list was capped. */
  truncated: boolean;
}
