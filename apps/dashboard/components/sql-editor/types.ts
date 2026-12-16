/**
 * Response shapes of POST /api/v1/projects/:id/database/query and
 * GET /api/v1/projects/:id/database/sql/metadata (see the API's sql-editor.types.ts).
 */

export type SqlRoleMode = 'owner' | 'anon' | 'authenticated';

export interface SqlColumn {
  name: string;
  dataTypeId: number;
  type: string;
}

export interface SqlStatementInfo {
  index: number;
  line: number;
  endLine: number;
  preview: string;
}

export interface SqlStatementResult {
  index: number;
  command: string | null;
  commandTag: string | null;
  rowCount: number | null;
  columns: SqlColumn[];
  rows: unknown[][];
  returnedRows: number;
  truncated: boolean;
  copyOutput?: boolean;
  statement: SqlStatementInfo | null;
}

export interface SqlNotice {
  severity: string;
  message: string;
  code?: string;
  detail?: string;
  hint?: string;
}

export interface SqlRoleInfo {
  mode: SqlRoleMode;
  name: string | null;
  rlsApplies: boolean;
}

export interface SqlExecutionResult {
  // Legacy fields (last statement that returned rows).
  columns: string[];
  rows: Record<string, unknown>[];
  rowCount: number;
  executionTimeMs: number;
  // Present on API versions with the multi-statement SQL editor.
  results?: SqlStatementResult[];
  statementCount?: number;
  connectTimeMs?: number;
  role?: SqlRoleInfo;
  notices?: SqlNotice[];
  warnings?: string[];
  limits?: { statementTimeoutMs: number; maxRowsPerResult: number };
}

export interface SqlErrorDetails {
  code: string | null;
  severity: string | null;
  message: string;
  reason: string | null;
  detail: string | null;
  hint: string | null;
  where: string | null;
  internalQuery: string | null;
  table: string | null;
  columnName: string | null;
  constraint: string | null;
  position: number | null;
  line: number | null;
  column: number | null;
  statement: SqlStatementInfo | null;
  executedStatements: number;
  rolledBack: boolean | null;
  role: SqlRoleInfo;
  executionTimeMs: number;
}

/** What the results panel shows after a run. */
export interface SqlRunError {
  /** HTTP status; undefined for network errors. */
  status?: number;
  message: string;
  details?: SqlErrorDetails;
  /** 1-based editor line/column offset of the text that was run (for "run selection"). */
  origin: { line: number; column: number };
}

export interface SqlMetadataRelation {
  schema: string;
  name: string;
  kind: 'table' | 'view' | 'materialized_view' | 'foreign_table' | 'partitioned_table';
  columns: Array<{ name: string; type: string }>;
}

export interface SqlMetadata {
  schemas: string[];
  relations: SqlMetadataRelation[];
  truncated: boolean;
}

/** Normalises a response from an older API (legacy fields only) into per-statement results. */
export function normaliseResults(result: SqlExecutionResult): SqlStatementResult[] {
  if (Array.isArray(result.results)) return result.results;
  const columns = (result.columns ?? []).map((name) => ({ name, dataTypeId: 0, type: '' }));
  return [
    {
      index: 0,
      command: columns.length > 0 ? 'SELECT' : null,
      commandTag: null,
      rowCount: result.rowCount ?? null,
      columns,
      rows: (result.rows ?? []).map((row) => columns.map((c) => row[c.name])),
      returnedRows: result.rows?.length ?? 0,
      truncated: false,
      statement: null,
    },
  ];
}

/**
 * Editor location of an error: the exact position when PostgreSQL gave one, otherwise the
 * start of the failing statement. Lines/columns are shifted by where the run text started
 * (when only a selection was run).
 */
export function errorLocation(
  error: SqlRunError,
): { line: number; column: number; endLine: number; exact: boolean } | null {
  const d = error.details;
  if (!d) return null;
  const { line: originLine, column: originColumn } = error.origin;
  if (d.line !== null && d.column !== null) {
    const line = originLine + d.line - 1;
    const column = d.line === 1 ? originColumn + d.column - 1 : d.column;
    return { line, column, endLine: line, exact: true };
  }
  if (d.statement) {
    return {
      line: originLine + d.statement.line - 1,
      column: d.statement.line === 1 ? originColumn : 1,
      endLine: originLine + d.statement.endLine - 1,
      exact: false,
    };
  }
  return null;
}

export function isSqlErrorDetails(value: unknown): value is SqlErrorDetails {
  return (
    !!value &&
    typeof value === 'object' &&
    'executedStatements' in value &&
    'message' in value &&
    !Array.isArray(value)
  );
}
