import type { Connection } from 'pg';

/** Column metadata from a RowDescription message. */
export interface RawField {
  name: string;
  dataTypeID: number;
}

/** One completed statement of a script. */
export interface RawStatementResult {
  /** CommandComplete tag, e.g. "SELECT 3", "INSERT 0 1", "CREATE TABLE". */
  commandTag: string | null;
  /** Columns, or null when the statement returned no rows (INSERT without RETURNING, DDL...). */
  fields: RawField[] | null;
  /** Retained rows in text format; at most `maxRowsPerResult`. */
  rows: (string | null)[][];
  /** Rows the server sent for this statement (retained or not). */
  receivedRows: number;
  /** True when some received rows were not retained. */
  truncated: boolean;
  /** True when the rows are COPY ... TO STDOUT output lines. */
  copyOutput: boolean;
}

export interface CappedQueryLimits {
  /** Rows kept per statement result. */
  maxRowsPerResult: number;
  /** Characters of cell data kept across the whole script. */
  maxRetainedChars: number;
  /** Rows the server may stream across the script before the query is cancelled. */
  maxScannedRows: number;
  /** Characters the server may stream across the script before the query is cancelled. */
  maxScannedChars: number;
}

export interface CappedQueryOutcome {
  /** Statements that completed, in order. A failed statement is not included. */
  results: RawStatementResult[];
  /** Error that stopped the script (DatabaseError or a connection error), if any. */
  error: unknown;
  /** The script ran COPY ... FROM STDIN, which was refused. */
  copyInRejected: boolean;
  /** The scan budget was exceeded and `onBudgetExceeded` was called. */
  budgetExceeded: boolean;
}

/** The protocol calls the query needs; pg's typings omit sendCopyFail. */
interface ProtocolConnection {
  query(text: string): void;
  sendCopyFail(message: string): void;
}

/**
 * A node-postgres "Submittable" that runs a script with the simple-query protocol (so it
 * may contain several statements) and streams rows instead of buffering them all.
 *
 * - Keeps at most `maxRowsPerResult` rows per statement and `maxRetainedChars` of cell data
 *   overall; later rows are counted but dropped, so memory stays bounded.
 * - Calls `onBudgetExceeded` once if the server streams more than the scan budget, so the
 *   caller can cancel the backend instead of reading an unbounded result.
 * - Refuses COPY ... FROM STDIN (there is no client stream to read from).
 *
 * Message routing follows pg's Client: rowDescription/dataRow/commandComplete per
 * statement, then readyForQuery once; on an ErrorResponse the client calls handleError and
 * does not call handleReadyForQuery.
 */
export class CappedSimpleQuery {
  readonly done: Promise<CappedQueryOutcome>;

  private readonly results: RawStatementResult[] = [];
  private current: RawStatementResult | null = null;
  private retainedChars = 0;
  private scannedRows = 0;
  private scannedChars = 0;
  private copyInRejected = false;
  private budgetExceeded = false;
  private settled = false;
  private resolveDone!: (outcome: CappedQueryOutcome) => void;

  constructor(
    readonly text: string,
    private readonly limits: CappedQueryLimits,
    private readonly onBudgetExceeded?: () => void,
  ) {
    this.done = new Promise((resolve) => {
      this.resolveDone = resolve;
    });
  }

  submit(connection: Connection): null {
    (connection as unknown as ProtocolConnection).query(this.text);
    return null;
  }

  handleRowDescription(msg: { fields: Array<{ name: string; dataTypeID: number }> }): void {
    this.current = this.newResult(
      msg.fields.map((f) => ({ name: f.name, dataTypeID: f.dataTypeID })),
      false,
    );
  }

  handleDataRow(msg: { fields: Array<string | null> }): void {
    if (!this.current) this.current = this.newResult([], false);
    this.accept(this.current, msg.fields);
  }

  handleCopyData(msg: { chunk: Buffer }): void {
    if (!this.current) this.current = this.newResult([{ name: 'copy_output', dataTypeID: 25 }], true);
    this.accept(this.current, [msg.chunk.toString('utf8').replace(/\r?\n$/, '')]);
  }

  handleCommandComplete(msg: { text: string }): void {
    const result = this.current ?? this.newResult(null, false);
    result.commandTag = msg.text ?? null;
    this.results.push(result);
    this.current = null;
  }

  handleCopyInResponse(connection: Connection): void {
    this.copyInRejected = true;
    (connection as unknown as ProtocolConnection).sendCopyFail(
      'COPY FROM STDIN is not supported in the SQL editor',
    );
  }

  handleEmptyQuery(): void {
    // A script of only comments/whitespace produces no result.
  }

  handlePortalSuspended(): void {
    // Only used by the extended protocol with a row limit; not used here.
  }

  handleError(err: unknown): void {
    this.settle(err);
  }

  handleReadyForQuery(): void {
    this.settle(null);
  }

  private newResult(fields: RawField[] | null, copyOutput: boolean): RawStatementResult {
    return { commandTag: null, fields, rows: [], receivedRows: 0, truncated: false, copyOutput };
  }

  private accept(result: RawStatementResult, row: Array<string | null>): void {
    let chars = row.length;
    for (const cell of row) if (cell !== null) chars += cell.length;

    result.receivedRows++;
    this.scannedRows++;
    this.scannedChars += chars;

    if (
      result.rows.length < this.limits.maxRowsPerResult &&
      this.retainedChars + chars <= this.limits.maxRetainedChars
    ) {
      result.rows.push(row);
      this.retainedChars += chars;
    } else {
      result.truncated = true;
    }

    if (
      !this.budgetExceeded &&
      (this.scannedRows > this.limits.maxScannedRows || this.scannedChars > this.limits.maxScannedChars)
    ) {
      this.budgetExceeded = true;
      this.onBudgetExceeded?.();
    }
  }

  private settle(error: unknown): void {
    if (this.settled) return;
    this.settled = true;
    this.resolveDone({
      results: this.results,
      error,
      copyInRejected: this.copyInRejected,
      budgetExceeded: this.budgetExceeded,
    });
  }
}
