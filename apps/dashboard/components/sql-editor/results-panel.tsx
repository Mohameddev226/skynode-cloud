'use client';

import * as React from 'react';
import {
  AlertCircle,
  AlertTriangle,
  BarChart3,
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  Copy,
  Download,
  Info,
  Loader2,
  MessageSquare,
  ShieldAlert,
  ShieldCheck,
  Table2,
} from 'lucide-react';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { cn } from '@/lib/utils';
import { cellToText, copyToClipboard, downloadFile, exportFilename, toCsv, toJson, toTsv } from './export';
import {
  errorLocation,
  normaliseResults,
  type SqlExecutionResult,
  type SqlRoleInfo,
  type SqlRunError,
  type SqlStatementResult,
} from './types';

export type RunStatus = 'idle' | 'running' | 'success' | 'error';

interface ResultsPanelProps {
  status: RunStatus;
  result: SqlExecutionResult | null;
  error: SqlRunError | null;
  /** Date.now() when the current run started. */
  runningSince: number | null;
  /** Moves the editor cursor to a 1-based line/column. */
  onRevealLocation?: (line: number, column: number) => void;
}

const PAGE_SIZES = [50, 100, 250, 500];
const NUMERIC_TYPES = new Set(['int2', 'int4', 'int8', 'float4', 'float8', 'numeric', 'oid', 'money']);
const MAX_CELL_TITLE = 2000;

const formatCount = (n: number) => n.toLocaleString('en-US');
const formatMs = (ms: number) => (ms < 1000 ? `${Math.round(ms * 10) / 10} ms` : `${(ms / 1000).toFixed(2)} s`);

function describeStatement(r: SqlStatementResult): string {
  const command = r.command ?? 'Statement';
  if (r.columns.length > 0) return `${command} · ${formatCount(r.rowCount ?? r.returnedRows)} rows`;
  if (r.rowCount !== null) return `${command} · ${formatCount(r.rowCount)} affected`;
  return command;
}

/** The statement shown by default: the last one that returned rows, else the last one. */
function defaultIndex(results: SqlStatementResult[]): number {
  for (let i = results.length - 1; i >= 0; i--) if (results[i]!.columns.length > 0) return i;
  return Math.max(0, results.length - 1);
}

export function RoleBadge({ role }: { role: SqlRoleInfo }) {
  return role.rlsApplies ? (
    <span
      className="inline-flex items-center gap-1 rounded border border-emerald-500/30 bg-emerald-500/10 px-1.5 py-0.5 text-[10px] font-medium text-emerald-600 dark:text-emerald-400"
      title={`Ran as ${role.name ?? role.mode}. Row Level Security policies apply.`}
    >
      <ShieldCheck className="h-3 w-3" />
      {role.mode} · RLS applies
    </span>
  ) : (
    <span
      className="inline-flex items-center gap-1 rounded border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-medium text-amber-600 dark:text-amber-400"
      title={`Ran as the project owner role (${role.name ?? 'owner'}), which bypasses Row Level Security on the tables it owns.`}
    >
      <ShieldAlert className="h-3 w-3" />
      owner · bypasses RLS
    </span>
  );
}

function Cell({ value, type }: { value: unknown; type: string }) {
  if (value === null || value === undefined) {
    return <span className="italic text-muted-foreground/50">NULL</span>;
  }
  if (typeof value === 'boolean') {
    return <span className={value ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'}>{String(value)}</span>;
  }
  const text = cellToText(value);
  if (text === '') return <span className="italic text-muted-foreground/50">empty</span>;
  return <span className={cn(type === 'json' || type === 'jsonb' ? 'text-sky-700 dark:text-sky-300' : undefined)}>{text}</span>;
}

function ResultTable({ result }: { result: SqlStatementResult }) {
  const [pageSize, setPageSize] = React.useState(100);
  const [page, setPage] = React.useState(0);
  const [copiedCell, setCopiedCell] = React.useState<string | null>(null);

  React.useEffect(() => setPage(0), [result]);

  const total = result.rows.length;
  const pageCount = Math.max(1, Math.ceil(total / pageSize));
  const current = Math.min(page, pageCount - 1);
  const start = current * pageSize;
  const rows = result.rows.slice(start, start + pageSize);

  async function copyCell(key: string, value: unknown) {
    if (await copyToClipboard(value === null || value === undefined ? 'NULL' : cellToText(value))) {
      setCopiedCell(key);
      setTimeout(() => setCopiedCell((k) => (k === key ? null : k)), 1200);
    }
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      {result.truncated && (
        <div className="flex shrink-0 items-start gap-2 border-b border-amber-500/30 bg-amber-500/10 px-3 py-1.5 text-[11px] text-amber-700 dark:text-amber-300">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>
            Showing the first {formatCount(total)} of {formatCount(result.rowCount ?? result.returnedRows)} rows.
            Copy and export include only the rows shown. Add a LIMIT or narrow the query to see the rest.
          </span>
        </div>
      )}
      <div className="min-h-0 flex-1 overflow-auto">
        <table className="w-max min-w-full border-collapse text-left font-mono text-xs">
          <thead className="sticky top-0 z-10 bg-muted/90 backdrop-blur">
            <tr>
              <th className="sticky left-0 z-20 w-12 border-b border-r border-border bg-muted px-2 py-1.5 text-right text-[10px] font-normal text-muted-foreground/70">
                #
              </th>
              {result.columns.map((col, i) => (
                <th
                  key={`${col.name}-${i}`}
                  className={cn(
                    'whitespace-nowrap border-b border-r border-border px-3 py-1.5 font-semibold text-foreground last:border-r-0',
                    NUMERIC_TYPES.has(col.type) && 'text-right',
                  )}
                >
                  <div>{col.name}</div>
                  {col.type && <div className="text-[10px] font-normal text-muted-foreground">{col.type}</div>}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 ? (
              <tr>
                <td colSpan={result.columns.length + 1} className="px-3 py-6 text-center text-muted-foreground">
                  No rows returned
                </td>
              </tr>
            ) : (
              rows.map((row, r) => (
                <tr key={start + r} className="hover:bg-muted/40">
                  <td className="sticky left-0 border-b border-r border-border bg-background px-2 py-1 text-right text-[10px] text-muted-foreground/70">
                    {start + r + 1}
                  </td>
                  {result.columns.map((col, c) => {
                    const value = row[c];
                    const key = `${start + r}:${c}`;
                    const title = value === null || value === undefined ? 'NULL' : cellToText(value);
                    return (
                      <td
                        key={c}
                        onDoubleClick={() => copyCell(key, value)}
                        title={`${title.length > MAX_CELL_TITLE ? `${title.slice(0, MAX_CELL_TITLE)}…` : title}\n\nDouble-click to copy`}
                        className={cn(
                          'max-w-[28rem] truncate whitespace-nowrap border-b border-r border-border px-3 py-1 last:border-r-0',
                          NUMERIC_TYPES.has(col.type) && 'text-right tabular-nums',
                          copiedCell === key && 'bg-emerald-500/15',
                        )}
                      >
                        <Cell value={value} type={col.type} />
                      </td>
                    );
                  })}
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-border bg-card px-3 py-1 text-[11px] text-muted-foreground">
        <span className="font-mono">
          {total === 0 ? 'No rows' : `Rows ${formatCount(start + 1)}–${formatCount(Math.min(start + pageSize, total))} of ${formatCount(total)}`}
          {copiedCell && <span className="ml-2 text-emerald-600 dark:text-emerald-400">Cell copied</span>}
        </span>
        <div className="flex items-center gap-1">
          <label className="mr-1 flex items-center gap-1">
            <span className="hidden sm:inline">Rows per page</span>
            <select
              value={pageSize}
              onChange={(e) => {
                setPageSize(Number(e.target.value));
                setPage(0);
              }}
              className="h-6 rounded border border-border bg-background px-1 text-[11px] text-foreground"
              aria-label="Rows per page"
            >
              {PAGE_SIZES.map((size) => (
                <option key={size} value={size}>
                  {size}
                </option>
              ))}
            </select>
          </label>
          {[
            { icon: ChevronsLeft, label: 'First page', to: 0, disabled: current === 0 },
            { icon: ChevronLeft, label: 'Previous page', to: current - 1, disabled: current === 0 },
            { icon: ChevronRight, label: 'Next page', to: current + 1, disabled: current >= pageCount - 1 },
            { icon: ChevronsRight, label: 'Last page', to: pageCount - 1, disabled: current >= pageCount - 1 },
          ].map(({ icon: Icon, label, to, disabled }) => (
            <button
              key={label}
              type="button"
              onClick={() => setPage(to)}
              disabled={disabled}
              title={label}
              aria-label={label}
              className="flex h-6 w-6 items-center justify-center rounded hover:bg-muted hover:text-foreground disabled:pointer-events-none disabled:opacity-40"
            >
              <Icon className="h-3.5 w-3.5" />
            </button>
          ))}
          <span className="ml-1 font-mono">
            {current + 1}/{pageCount}
          </span>
        </div>
      </div>
    </div>
  );
}

function ExportMenu({ result }: { result: SqlStatementResult }) {
  const [copied, setCopied] = React.useState<string | null>(null);
  const disabled = result.columns.length === 0;

  async function copy(kind: string, text: string) {
    if (await copyToClipboard(text)) {
      setCopied(kind);
      setTimeout(() => setCopied(null), 1500);
    }
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild disabled={disabled}>
        <button
          type="button"
          className="flex h-6 items-center gap-1 rounded border border-border bg-background px-2 text-[11px] text-muted-foreground hover:text-foreground disabled:opacity-40"
          title={disabled ? 'This statement returned no rows' : 'Copy or download the rows of this result'}
        >
          {copied ? <Check className="h-3 w-3 text-emerald-500" /> : <Download className="h-3 w-3" />}
          {copied ? `Copied ${copied}` : 'Export'}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-48">
        <DropdownMenuLabel className="text-[11px] font-normal text-muted-foreground">
          {formatCount(result.rows.length)} rows
        </DropdownMenuLabel>
        <DropdownMenuItem onClick={() => copy('CSV', toCsv(result.columns, result.rows))}>
          <Copy className="mr-2 h-3.5 w-3.5" /> Copy as CSV
        </DropdownMenuItem>
        <DropdownMenuItem onClick={() => copy('for spreadsheet', toTsv(result.columns, result.rows))}>
          <Copy className="mr-2 h-3.5 w-3.5" /> Copy for spreadsheet
        </DropdownMenuItem>
        <DropdownMenuItem onClick={() => copy('JSON', toJson(result.columns, result.rows))}>
          <Copy className="mr-2 h-3.5 w-3.5" /> Copy as JSON
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          onClick={() => downloadFile(toCsv(result.columns, result.rows), exportFilename('csv'), 'text/csv;charset=utf-8')}
        >
          <Download className="mr-2 h-3.5 w-3.5" /> Download CSV
        </DropdownMenuItem>
        <DropdownMenuItem
          onClick={() => downloadFile(toJson(result.columns, result.rows), exportFilename('json'), 'application/json')}
        >
          <Download className="mr-2 h-3.5 w-3.5" /> Download JSON
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function ErrorView({ error, onRevealLocation }: { error: SqlRunError; onRevealLocation?: ResultsPanelProps['onRevealLocation'] }) {
  const d = error.details;
  const location = errorLocation(error);

  let title = 'Query failed';
  let explanation: string | null = null;
  if (error.status === undefined) {
    title = 'Could not reach the API';
    explanation = 'Check your connection and try again. The query may not have run.';
  } else if (error.status === 503) {
    title = 'Project database unavailable';
    explanation =
      "No query was run. The SQL editor only runs against this project's own database and never falls back to another one.";
  } else if (error.status === 429) {
    // The SQL editor's own concurrency limit, or the API's general request rate limit.
    title = /SQL (query|queries) running|SQL editor is busy/.test(error.message) ? 'Too many queries running' : 'Too many requests';
    explanation = 'No query was run. Wait a moment and try again.';
  } else if (error.status === 401 || error.status === 403) {
    title = 'Not allowed';
  } else if (error.status === 404) {
    title = 'Project not found';
  } else if (d?.reason === 'timeout') {
    title = 'Query timed out';
    explanation = 'Add a LIMIT, add an index, or split the script into smaller parts.';
  } else if (d?.reason === 'lock_timeout') {
    title = 'Waiting for a lock timed out';
  } else if (d?.reason === 'result_too_large') {
    title = 'Result too large';
  } else if (d) {
    title = d.severity === 'FATAL' ? 'Fatal error' : 'SQL error';
  }

  const rows: Array<[string, string | null | undefined]> = d
    ? [
        ['PostgreSQL', d.message !== error.message ? d.message : null],
        ['Detail', d.detail],
        ['Hint', d.hint],
        ['Table', d.table],
        ['Column', d.columnName],
        ['Constraint', d.constraint],
        ['Context', d.where],
        ['Internal query', d.internalQuery],
      ]
    : [];

  let transactionNote: string | null = null;
  if (d && d.executedStatements > 0) {
    const ran = d.executedStatements === 1 ? 'Statement 1' : `Statements 1–${d.executedStatements}`;
    transactionNote =
      d.rolledBack === null
        ? `${ran} ran before the error. The script used explicit transaction control, so work committed before the error was kept.`
        : `${ran} ran but ${d.executedStatements === 1 ? 'was' : 'were'} rolled back: a script runs as a single transaction unless it uses BEGIN/COMMIT.`;
  } else if (d && d.code === '42601') {
    transactionNote = 'Nothing was run: PostgreSQL checks the syntax of the whole script first.';
  }

  return (
    <div className="h-full overflow-auto p-3">
      <div className="rounded-md border border-destructive/40 bg-destructive/5 p-3 text-xs">
        <div className="flex flex-wrap items-center gap-2 font-semibold text-destructive">
          <AlertCircle className="h-4 w-4 shrink-0" />
          <span>{title}</span>
          {d?.code && (
            <span className="rounded bg-destructive/10 px-1.5 py-0.5 font-mono text-[10px]" title="SQLSTATE error code">
              {d.code}
            </span>
          )}
        </div>
        <p className="mt-2 whitespace-pre-wrap font-mono text-[12px] text-foreground">{error.message}</p>
        {explanation && <p className="mt-1 text-muted-foreground">{explanation}</p>}

        {rows.some(([, v]) => v) && (
          <dl className="mt-3 grid grid-cols-[max-content_1fr] gap-x-3 gap-y-1">
            {rows
              .filter(([, value]) => value)
              .map(([label, value]) => (
                <React.Fragment key={label}>
                  <dt className="text-muted-foreground">{label}</dt>
                  <dd className="whitespace-pre-wrap break-words font-mono text-foreground">{value}</dd>
                </React.Fragment>
              ))}
          </dl>
        )}

        {(location || d?.statement) && (
          <div className="mt-3 flex flex-wrap items-center gap-2 text-muted-foreground">
            {location && (
              <span className="font-mono">
                {location.exact ? `Line ${location.line}, column ${location.column}` : `Line ${location.line}`}
              </span>
            )}
            {d?.statement && (
              <span className="min-w-0 max-w-full truncate font-mono" title={d.statement.preview}>
                · Statement {d.statement.index + 1}: {d.statement.preview}
              </span>
            )}
            {location && onRevealLocation && (
              <button
                type="button"
                onClick={() => onRevealLocation(location.line, location.column)}
                className="rounded border border-border bg-background px-2 py-0.5 text-[11px] text-foreground hover:bg-muted"
              >
                Go to line
              </button>
            )}
          </div>
        )}
        {transactionNote && <p className="mt-2 text-muted-foreground">{transactionNote}</p>}
        {d && (
          <div className="mt-2 flex items-center gap-2 text-[11px] text-muted-foreground">
            <RoleBadge role={d.role} />
            <span className="font-mono">{formatMs(d.executionTimeMs)}</span>
          </div>
        )}
      </div>
    </div>
  );
}

function MessagesView({ result, results }: { result: SqlExecutionResult; results: SqlStatementResult[] }) {
  const notices = result.notices ?? [];
  const warnings = result.warnings ?? [];
  return (
    <div className="h-full space-y-3 overflow-auto p-3 font-mono text-xs">
      {warnings.map((w) => (
        <div key={w} className="flex items-start gap-2 rounded border border-amber-500/30 bg-amber-500/10 p-2 text-amber-700 dark:text-amber-300">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span className="whitespace-pre-wrap">{w}</span>
        </div>
      ))}
      {notices.map((n, i) => (
        <div key={i} className="rounded border border-border p-2">
          <span className="mr-2 rounded bg-muted px-1 text-[10px] font-semibold text-muted-foreground">{n.severity}</span>
          <span className="whitespace-pre-wrap text-foreground">{n.message}</span>
          {n.detail && <div className="mt-1 text-muted-foreground">Detail: {n.detail}</div>}
          {n.hint && <div className="mt-1 text-muted-foreground">Hint: {n.hint}</div>}
        </div>
      ))}
      <div className="space-y-1">
        {results.map((r) => (
          <div key={r.index} className="flex items-center gap-2 text-muted-foreground">
            <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-500" />
            <span className="text-foreground">{r.commandTag ?? r.command ?? 'OK'}</span>
            {r.statement && <span className="truncate" title={r.statement.preview}>— line {r.statement.line}: {r.statement.preview}</span>}
          </div>
        ))}
      </div>
    </div>
  );
}

export function ResultsPanel({ status, result, error, runningSince, onRevealLocation }: ResultsPanelProps) {
  const results = React.useMemo(() => (result ? normaliseResults(result) : []), [result]);
  const [selected, setSelected] = React.useState(0);
  const [view, setView] = React.useState<'results' | 'messages' | 'chart'>('results');
  const [elapsed, setElapsed] = React.useState(0);

  React.useEffect(() => {
    setSelected(defaultIndex(results));
    setView('results');
  }, [results]);

  React.useEffect(() => {
    if (status !== 'running' || runningSince === null) return;
    setElapsed(Date.now() - runningSince);
    const timer = setInterval(() => setElapsed(Date.now() - runningSince), 100);
    return () => clearInterval(timer);
  }, [status, runningSince]);

  const current = results[selected] ?? results[0] ?? null;
  const messageCount = (result?.notices?.length ?? 0) + (result?.warnings?.length ?? 0);
  const totalAffected = results.reduce((sum, r) => sum + (r.columns.length === 0 && r.rowCount ? r.rowCount : 0), 0);

  const tabClass = (active: boolean) =>
    cn(
      'flex h-8 items-center gap-1.5 border-b-2 transition-colors',
      active ? 'border-emerald-500 font-semibold text-foreground' : 'border-transparent text-muted-foreground hover:text-foreground',
    );

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      {/* Tabs + status */}
      <div className="flex min-h-8 shrink-0 flex-wrap items-center justify-between gap-x-4 border-b border-border bg-card px-3 text-xs">
        <div className="flex items-center gap-4 font-medium">
          <button type="button" onClick={() => setView('results')} className={tabClass(view === 'results')}>
            <Table2 className="h-3.5 w-3.5" />
            Results
          </button>
          <button type="button" onClick={() => setView('messages')} className={tabClass(view === 'messages')} disabled={!result}>
            <MessageSquare className="h-3.5 w-3.5" />
            Messages
            {messageCount > 0 && (
              <span className="rounded-full bg-amber-500/15 px-1.5 text-[10px] text-amber-700 dark:text-amber-300">{messageCount}</span>
            )}
          </button>
          <button type="button" onClick={() => setView('chart')} className={tabClass(view === 'chart')}>
            <BarChart3 className="h-3.5 w-3.5" />
            Chart
          </button>
        </div>

        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 py-1 font-mono text-[11px] text-muted-foreground">
          {status === 'running' && (
            <span className="flex items-center gap-1.5" role="status">
              <Loader2 className="h-3.5 w-3.5 animate-spin text-emerald-500" />
              Running… {formatMs(elapsed)}
            </span>
          )}
          {status === 'success' && result && (
            <>
              <span className="flex items-center gap-1 text-emerald-600 dark:text-emerald-400" role="status">
                <CheckCircle2 className="h-3.5 w-3.5" />
                Success
              </span>
              {results.length > 1 && <span>{results.length} statements</span>}
              {current && current.columns.length > 0 && <span>{formatCount(current.rowCount ?? current.returnedRows)} rows</span>}
              {totalAffected > 0 && <span>{formatCount(totalAffected)} affected</span>}
              <span title="Time PostgreSQL took to run the script">{formatMs(result.executionTimeMs)}</span>
              {result.role && <RoleBadge role={result.role} />}
              {current && view === 'results' && <ExportMenu result={current} />}
            </>
          )}
          {status === 'error' && (
            <span className="flex items-center gap-1 text-destructive" role="status">
              <AlertCircle className="h-3.5 w-3.5" />
              Failed
            </span>
          )}
        </div>
      </div>

      {/* Statement switcher */}
      {status === 'success' && results.length > 1 && view === 'results' && (
        <div className="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-border bg-muted/30 px-2 py-1">
          {results.map((r, i) => (
            <button
              key={r.index}
              type="button"
              onClick={() => setSelected(i)}
              title={r.statement ? `Line ${r.statement.line}: ${r.statement.preview}` : undefined}
              className={cn(
                'shrink-0 rounded px-2 py-0.5 font-mono text-[11px] transition-colors',
                i === selected
                  ? 'bg-background text-foreground shadow-sm ring-1 ring-border'
                  : 'text-muted-foreground hover:bg-background/60 hover:text-foreground',
              )}
            >
              <span className="mr-1 text-muted-foreground/70">{i + 1}</span>
              {describeStatement(r)}
            </button>
          ))}
        </div>
      )}

      {/* Body */}
      <div className="min-h-0 flex-1">
        {status === 'idle' && !result && !error && (
          <div className="flex h-full flex-col items-center justify-center gap-1 p-4 text-center text-xs text-muted-foreground">
            <p>
              Press <strong className="text-foreground">Run</strong> or <kbd className="rounded border border-border px-1 font-mono">Ctrl</kbd>+
              <kbd className="rounded border border-border px-1 font-mono">Enter</kbd> to run the script, or the selected text.
            </p>
            <p className="text-[11px] text-muted-foreground/70">
              Separate statements with semicolons. Each statement gets its own result.
            </p>
          </div>
        )}

        {status === 'running' && !result && (
          <div className="flex h-full items-center justify-center gap-2 text-xs text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin text-emerald-500" />
            Running query…
          </div>
        )}

        {status === 'error' && error && <ErrorView error={error} onRevealLocation={onRevealLocation} />}

        {status === 'success' && result && view === 'results' && current && (
          current.columns.length > 0 ? (
            <ResultTable result={current} />
          ) : (
            <div className="flex h-full flex-col items-center justify-center gap-1 p-4 text-center text-xs">
              <CheckCircle2 className="h-5 w-5 text-emerald-500" />
              <p className="font-mono text-foreground">{current.commandTag ?? current.command ?? 'Success'}</p>
              <p className="text-muted-foreground">
                {current.rowCount !== null
                  ? `${formatCount(current.rowCount)} ${current.rowCount === 1 ? 'row' : 'rows'} affected`
                  : 'Success. No rows returned.'}
              </p>
            </div>
          )
        )}

        {status === 'success' && result && view === 'results' && !current && (
          <div className="flex h-full items-center justify-center gap-2 text-xs text-muted-foreground">
            <Info className="h-4 w-4" />
            {result.warnings?.[0] ?? 'Nothing was run.'}
          </div>
        )}

        {result && view === 'messages' && status !== 'running' && <MessagesView result={result} results={results} />}

        {view === 'chart' && status !== 'error' && (
          <div className="flex h-full flex-col items-center justify-center gap-2 text-xs text-muted-foreground">
            <BarChart3 className="h-8 w-8 text-emerald-500 opacity-60" />
            <p>Charts are not available yet.</p>
            <p className="text-[11px] text-muted-foreground/60">Use Results to inspect, copy or export the data.</p>
          </div>
        )}
      </div>
    </div>
  );
}
