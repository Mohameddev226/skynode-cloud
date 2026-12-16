'use client';

import * as React from 'react';
import { useParams } from 'next/navigation';
import dynamic from 'next/dynamic';
import {
  Play,
  Save,
  Plus,
  Trash2,
  ChevronDown,
  ChevronRight,
  Check,
  Search,
  Sparkles,
  Star,
  X,
  Edit2,
  PanelLeft,
  ShieldAlert,
  ShieldCheck,
  CircleAlert,
  CircleCheck,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { cn } from '@/lib/utils';
import api from '@/lib/api';
import { useTheme } from '@/providers/theme-provider';
import { ResultsPanel, type RunStatus } from '@/components/sql-editor/results-panel';
import { registerSqlCompletion, setCompletionMetadata } from '@/components/sql-editor/sql-completion';
import {
  errorLocation,
  isSqlErrorDetails,
  normaliseResults,
  type SqlExecutionResult,
  type SqlMetadata,
  type SqlRoleMode,
  type SqlRunError,
} from '@/components/sql-editor/types';

// Monaco editor — client-side dynamic load with hydration-safe fallback
const MonacoEditor = dynamic(() => import('@monaco-editor/react'), {
  ssr: false,
  loading: () => (
    <div className="flex h-full w-full items-center justify-center bg-background text-xs text-muted-foreground font-mono">
      Loading SQL editor...
    </div>
  ),
});

interface SavedQuery {
  id: string;
  name: string;
  sql: string;
  folder: 'shared' | 'favorites' | 'private' | 'logs';
  isFavorite?: boolean;
  createdAt: number;
  updatedAt: number;
}

interface HistoryItem {
  id: string;
  sql: string;
  executedAt: number;
  rowCount: number;
  durationMs: number;
  // Added with the multi-statement editor; older stored items do not have them.
  status?: 'success' | 'error';
  error?: string;
  statementCount?: number;
  role?: SqlRoleMode;
}

/** Must match the API's SQL_EDITOR_MAX_SQL_LENGTH. */
const MAX_SQL_LENGTH = 100_000;
const HISTORY_LIMIT = 50;
const MARKER_OWNER = 'skynode-sql';
const DDL_COMMAND = /^(CREATE|ALTER|DROP|COMMENT|GRANT|REVOKE|RENAME|IMPORT)/;

const ROLE_OPTIONS: Array<{ value: SqlRoleMode; label: string; description: string }> = [
  {
    value: 'owner',
    label: 'owner',
    description: "The project's database owner role. Bypasses RLS on the tables it owns.",
  },
  {
    value: 'anon',
    label: 'anon',
    description: 'Like a request made with the anon key. RLS policies apply.',
  },
  {
    value: 'authenticated',
    label: 'authenticated',
    description: 'Like a signed-in request with no specific user. RLS policies apply.',
  },
];

const TEMPLATES: { id: string; name: string; sql: string }[] = [
  {
    id: 'user-growth',
    name: 'User growth',
    sql: `-- User growth\n-- Track how your user base is trending over time\nSELECT\n  date_trunc('week', created_at) AS week,\n  count(distinct id) AS active_users\nFROM auth.users\nGROUP BY 1\nORDER BY 1 DESC;`,
  },
  {
    id: 'table-sizes',
    name: 'Table sizes & rows',
    sql: `-- Table sizes & disk usage\nSELECT\n  table_schema,\n  table_name,\n  pg_size_pretty(pg_total_relation_size(quote_ident(table_schema) || '.' || quote_ident(table_name))) AS total_size\nFROM information_schema.tables\nWHERE table_schema NOT IN ('pg_catalog', 'information_schema')\nORDER BY pg_total_relation_size(quote_ident(table_schema) || '.' || quote_ident(table_name)) DESC;`,
  },
  {
    id: 'show-tables',
    name: 'List all project tables',
    sql: `-- List all user tables in public and auth schemas\nSELECT\n  table_schema,\n  table_name,\n  table_type\nFROM information_schema.tables\nWHERE table_schema IN ('public', 'auth')\nORDER BY table_schema, table_name;`,
  },
  {
    id: 'active-sessions',
    name: 'Active sessions',
    sql: `-- Inspect active login sessions\nSELECT\n  id,\n  user_id,\n  created_at,\n  expires_at\nFROM auth.sessions\nORDER BY created_at DESC\nLIMIT 20;`,
  },
];

const DEFAULT_SQL = `-- Welcome to the SQL editor
-- Run with Ctrl+Enter (Cmd+Enter on Mac). Select text to run only that part.
-- Separate statements with semicolons: each statement gets its own result.

SELECT table_schema, table_name
FROM information_schema.tables
WHERE table_schema NOT IN ('pg_catalog', 'information_schema')
ORDER BY table_schema, table_name;
`;

const INITIAL_QUERIES: SavedQuery[] = [
  {
    id: 'q-1',
    name: 'Untitled query',
    sql: DEFAULT_SQL,
    folder: 'private',
    isFavorite: false,
    createdAt: 1700000000000,
    updatedAt: 1700000000000,
  },
];

function firstLine(sql: string): string {
  return sql.replace(/^\s*--\s*/, '').split('\n')[0]?.trim().slice(0, 40) || 'query';
}

export default function SqlEditorPage() {
  const params = useParams();
  const slug = params.slug as string;
  const storageKey = `skynode_sql_queries_${slug}`;
  const historyStorageKey = `skynode_query_history_${slug}`;
  const splitStorageKey = 'skynode_sql_editor_split';
  const { resolvedTheme } = useTheme();

  // Initial Queries — initialized with constant to ensure identical SSR and client hydration
  const [queries, setQueries] = React.useState<SavedQuery[]>(INITIAL_QUERIES);
  const [openTabIds, setOpenTabIds] = React.useState<string[]>(['q-1']);
  const [activeQueryId, setActiveQueryId] = React.useState<string>('q-1');

  const activeQuery = queries.find((q) => q.id === activeQueryId) ?? queries[0]!;
  const [sqlCode, setSqlCode] = React.useState(activeQuery?.sql ?? DEFAULT_SQL);
  // Unsaved edits per tab, so switching tabs never discards work.
  const draftsRef = React.useRef<Record<string, string>>({});

  // Load stored queries from localStorage safely after client hydration.
  // The editor text is set here too: the stored active query can have the same id as the
  // initial one, in which case the tab-switch effect below does not run.
  React.useEffect(() => {
    try {
      const stored = localStorage.getItem(storageKey);
      if (stored) {
        const parsed = JSON.parse(stored);
        if (Array.isArray(parsed) && parsed.length > 0) {
          const stored_ = parsed as SavedQuery[];
          const nextActive = stored_.find((q) => q.id === activeQueryId) ?? stored_[0]!;
          setQueries(stored_);
          setActiveQueryId(nextActive.id);
          setOpenTabIds((prev) => {
            const valid = prev.filter((id) => stored_.some((q) => q.id === id));
            return valid.length > 0 ? valid : [nextActive.id];
          });
          setSqlCode(draftsRef.current[nextActive.id] ?? nextActive.sql);
        }
      }
    } catch {}
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [storageKey]);
  const [dirtyQueries, setDirtyQueries] = React.useState<Record<string, boolean>>({});
  const [savedFeedback, setSavedFeedback] = React.useState(false);

  // Group collapses in sidebar
  const [collapsedGroups, setCollapsedGroups] = React.useState<Record<string, boolean>>({
    shared: true,
    favorites: true,
    private: false,
    logs: true,
  });

  // UI state
  const [searchFilter, setSearchFilter] = React.useState('');
  const [showLeftSidebar, setShowLeftSidebar] = React.useState(true);
  const [isNarrow, setIsNarrow] = React.useState(false);
  const [editingTitleId, setEditingTitleId] = React.useState<string | null>(null);
  const [editingTitleText, setEditingTitleText] = React.useState('');
  const [selectedText, setSelectedText] = React.useState('');
  const [role, setRole] = React.useState<SqlRoleMode>('owner');

  // Results & execution state
  const [result, setResult] = React.useState<SqlExecutionResult | null>(null);
  const [runError, setRunError] = React.useState<SqlRunError | null>(null);
  const [status, setStatus] = React.useState<RunStatus>('idle');
  const [runningSince, setRunningSince] = React.useState<number | null>(null);

  // Editor/results split (percentage of height for the editor)
  const [editorPct, setEditorPct] = React.useState(55);
  const splitContainerRef = React.useRef<HTMLDivElement>(null);

  // Monaco instances (monaco-editor types are not installed; Monaco loads from a CDN)
  const editorRef = React.useRef<any>(null);
  const monacoRef = React.useRef<any>(null);

  // Execution history
  const [queryHistory, setQueryHistory] = React.useState<HistoryItem[]>([]);

  React.useEffect(() => {
    try {
      const stored = localStorage.getItem(historyStorageKey);
      if (stored) {
        const parsed = JSON.parse(stored);
        if (Array.isArray(parsed)) setQueryHistory(parsed);
      }
    } catch {}
  }, [historyStorageKey]);

  // Narrow layouts: the sidebar starts hidden and opens as an overlay. Measured on the page
  // itself, not the viewport, because the dashboard's own sidebar takes part of the width.
  const rootRef = React.useRef<HTMLDivElement>(null);
  React.useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    let wasNarrow: boolean | null = null;
    const apply = () => {
      const narrow = el.clientWidth < 768;
      if (narrow === wasNarrow) return;
      wasNarrow = narrow;
      setIsNarrow(narrow);
      if (narrow) setShowLeftSidebar(false);
    };
    apply();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(apply);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  React.useEffect(() => {
    try {
      const stored = Number(localStorage.getItem(splitStorageKey));
      if (stored >= 20 && stored <= 85) setEditorPct(stored);
    } catch {}
  }, []);

  // Autocomplete metadata (tables, columns) for this project
  const loadMetadata = React.useCallback(async () => {
    const res = await api.get<SqlMetadata>(`/api/v1/projects/${slug}/database/sql/metadata`);
    if (res.success && res.data && Array.isArray(res.data.relations)) {
      setCompletionMetadata(res.data);
    }
  }, [slug]);

  React.useEffect(() => {
    void loadMetadata();
    return () => setCompletionMetadata(null);
  }, [loadMetadata]);

  function saveHistoryItem(item: Omit<HistoryItem, 'id' | 'executedAt'>) {
    const entry: HistoryItem = {
      id: `h-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      executedAt: Date.now(),
      ...item,
    };
    setQueryHistory((prev) => {
      const next = [entry, ...prev].slice(0, HISTORY_LIMIT);
      try {
        localStorage.setItem(historyStorageKey, JSON.stringify(next));
      } catch {}
      return next;
    });
  }

  function clearHistory() {
    if (!window.confirm('Clear the query history for this project? Saved queries are not affected.')) return;
    setQueryHistory([]);
    try {
      localStorage.removeItem(historyStorageKey);
    } catch {}
  }

  // Persist queries to localStorage
  const saveQueriesToStorage = React.useCallback(
    (newQueries: SavedQuery[]) => {
      try {
        localStorage.setItem(storageKey, JSON.stringify(newQueries));
      } catch (err) {
        console.error('Failed to save queries to localStorage', err);
      }
    },
    [storageKey],
  );

  function clearMarkers() {
    const model = editorRef.current?.getModel?.();
    if (model && monacoRef.current) monacoRef.current.editor.setModelMarkers(model, MARKER_OWNER, []);
  }

  // When switching tabs, load that tab's draft (or saved SQL) and reset results.
  // Only on a real switch: on mount this would overwrite the SQL restored from storage
  // with the initial query's (also under StrictMode's second effect run).
  const syncedTabIdRef = React.useRef(activeQueryId);
  React.useEffect(() => {
    if (syncedTabIdRef.current === activeQueryId) return;
    syncedTabIdRef.current = activeQueryId;
    if (activeQuery) {
      setSqlCode(draftsRef.current[activeQuery.id] ?? activeQuery.sql);
      setResult(null);
      setRunError(null);
      setStatus('idle');
      clearMarkers();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeQueryId]);

  // Handle code changes in Monaco
  function handleCodeChange(newCode: string | undefined) {
    const val = newCode ?? '';
    setSqlCode(val);
    clearMarkers();
    const dirty = !!activeQuery && val !== activeQuery.sql;
    if (dirty) draftsRef.current[activeQueryId] = val;
    else delete draftsRef.current[activeQueryId];
    setDirtyQueries((prev) => ({ ...prev, [activeQueryId]: dirty }));
  }

  function openNewQuery(name: string, sql: string, idPrefix = 'q') {
    const newId = `${idPrefix}-${Date.now()}`;
    const newQuery: SavedQuery = {
      id: newId,
      name,
      sql,
      folder: 'private',
      isFavorite: false,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const updated = [newQuery, ...queries];
    setQueries(updated);
    saveQueriesToStorage(updated);
    setOpenTabIds((prev) => [...prev, newId]);
    setActiveQueryId(newId);
    if (isNarrow) setShowLeftSidebar(false);
  }

  function handleCreateNewQuery() {
    openNewQuery('Untitled query', `-- Untitled query\nSELECT 1;\n`);
  }

  function handleOpenQuery(id: string) {
    if (!openTabIds.includes(id)) setOpenTabIds((prev) => [...prev, id]);
    setActiveQueryId(id);
    if (isNarrow) setShowLeftSidebar(false);
  }

  function handleCloseTab(id: string, e: React.MouseEvent) {
    e.stopPropagation();
    if (dirtyQueries[id] && !window.confirm('This tab has unsaved changes. Close it anyway? (The saved version is kept.)')) {
      return;
    }
    delete draftsRef.current[id];
    setDirtyQueries((prev) => ({ ...prev, [id]: false }));
    const remaining = openTabIds.filter((tId) => tId !== id);
    setOpenTabIds(remaining);
    if (activeQueryId === id && remaining.length > 0) {
      setActiveQueryId(remaining[remaining.length - 1]!);
    }
  }

  // Save current query (auto-titles "Untitled query" from a leading comment)
  function handleSaveQuery() {
    if (!activeQuery) return;
    let newName = activeQuery.name;
    if (activeQuery.name === 'Untitled query') {
      const match = sqlCode.trim().match(/^--\s*([^\n\r]+)/);
      if (match && match[1]?.trim()) newName = match[1].trim();
    }
    const updated = queries.map((q) =>
      q.id === activeQueryId ? { ...q, sql: sqlCode, name: newName, updatedAt: Date.now() } : q,
    );
    setQueries(updated);
    saveQueriesToStorage(updated);
    delete draftsRef.current[activeQueryId];
    setDirtyQueries((prev) => ({ ...prev, [activeQueryId]: false }));
    setSavedFeedback(true);
    setTimeout(() => setSavedFeedback(false), 2000);
  }

  function handleDeleteQuery(id: string, e: React.MouseEvent) {
    e.stopPropagation();
    if (queries.length <= 1) return;
    const target = queries.find((q) => q.id === id);
    if (!window.confirm(`Delete "${target?.name ?? 'this query'}"? This cannot be undone.`)) return;
    const remaining = queries.filter((q) => q.id !== id);
    setQueries(remaining);
    saveQueriesToStorage(remaining);
    delete draftsRef.current[id];
    setOpenTabIds((prev) => {
      const next = prev.filter((tId) => tId !== id);
      return next.length > 0 ? next : [remaining[0]!.id];
    });
    if (activeQueryId === id) setActiveQueryId(remaining[0]!.id);
  }

  function handleToggleFavorite(id: string, e: React.MouseEvent) {
    e.stopPropagation();
    const updated = queries.map((q) => (q.id === id ? { ...q, isFavorite: !q.isFavorite } : q));
    setQueries(updated);
    saveQueriesToStorage(updated);
  }

  function handleStartRename(q: SavedQuery, e: React.MouseEvent) {
    e.stopPropagation();
    setEditingTitleId(q.id);
    setEditingTitleText(q.name);
  }

  function handleFinishRename() {
    if (!editingTitleId) return;
    const trimmed = editingTitleText.trim() || 'Untitled query';
    const updated = queries.map((q) =>
      q.id === editingTitleId ? { ...q, name: trimmed, updatedAt: Date.now() } : q,
    );
    setQueries(updated);
    saveQueriesToStorage(updated);
    setEditingTitleId(null);
  }

  function revealLocation(line: number, column: number) {
    const editor = editorRef.current;
    if (!editor) return;
    editor.revealLineInCenter(line);
    editor.setPosition({ lineNumber: line, column });
    editor.focus();
  }

  function showErrorMarker(error: SqlRunError) {
    const editor = editorRef.current;
    const monaco = monacoRef.current;
    const model = editor?.getModel?.();
    const location = errorLocation(error);
    if (!monaco || !model || !location) return;
    const lastLine = model.getLineCount();
    const line = Math.min(Math.max(1, location.line), lastLine);
    let range;
    if (location.exact) {
      const word = model.getWordAtPosition({ lineNumber: line, column: location.column });
      range = {
        startLineNumber: line,
        startColumn: location.column,
        endLineNumber: line,
        endColumn: word ? word.endColumn : location.column + 1,
      };
    } else {
      const endLine = Math.min(Math.max(line, location.endLine), lastLine);
      range = { startLineNumber: line, startColumn: 1, endLineNumber: endLine, endColumn: model.getLineMaxColumn(endLine) };
    }
    monaco.editor.setModelMarkers(model, MARKER_OWNER, [
      { ...range, message: error.message, severity: monaco.MarkerSeverity.Error },
    ]);
  }

  // Run the selection, or the whole script, against the project's database
  async function runQuery() {
    if (status === 'running') return;
    const editor = editorRef.current;
    const model = editor?.getModel?.();
    const selection = editor?.getSelection?.();
    let text = sqlCode;
    let origin = { line: 1, column: 1 };
    if (model && selection && !selection.isEmpty()) {
      text = model.getValueInRange(selection);
      origin = { line: selection.startLineNumber, column: selection.startColumn };
    } else if (model) {
      text = model.getValue();
    }
    if (!text.trim()) return;

    clearMarkers();
    setResult(null);
    setRunError(null);

    if (text.length > MAX_SQL_LENGTH) {
      setRunError({
        status: 400,
        message: `The script is ${text.length.toLocaleString('en-US')} characters; the limit is ${MAX_SQL_LENGTH.toLocaleString('en-US')}. Run a smaller part by selecting it.`,
        origin,
      });
      setStatus('error');
      return;
    }

    setStatus('running');
    setRunningSince(Date.now());

    // Only send `role` when it is not the default, so older API versions keep working.
    const res = await api.post<SqlExecutionResult>(`/api/v1/projects/${slug}/database/query`, {
      sql: text,
      ...(role !== 'owner' ? { role } : {}),
    });
    setRunningSince(null);

    if (!res.success || !res.data) {
      const details = isSqlErrorDetails(res.error?.details) ? res.error?.details : undefined;
      const error: SqlRunError = {
        status: res.error?.status,
        message: res.error?.message ?? 'Query execution failed',
        details,
        origin,
      };
      setRunError(error);
      setStatus('error');
      showErrorMarker(error);
      saveHistoryItem({
        sql: text,
        rowCount: 0,
        durationMs: details?.executionTimeMs ?? 0,
        status: 'error',
        error: error.message.slice(0, 200),
        role,
      });
      return;
    }

    const data = res.data;
    const statements = normaliseResults(data);
    setResult(data);
    setStatus('success');
    saveHistoryItem({
      sql: text,
      rowCount: data.rowCount ?? 0,
      durationMs: data.executionTimeMs ?? 0,
      status: 'success',
      statementCount: statements.length,
      role,
    });
    // Auto-save the query on a successful run (existing behaviour)
    handleSaveQuery();
    if (statements.some((r) => DDL_COMMAND.test(r.command ?? ''))) void loadMetadata();
  }

  // Monaco commands are registered once, so they call the latest handlers through refs.
  const runRef = React.useRef(runQuery);
  const saveRef = React.useRef(handleSaveQuery);
  runRef.current = runQuery;
  saveRef.current = handleSaveQuery;

  function handleEditorMount(editor: any, monaco: any) {
    editorRef.current = editor;
    monacoRef.current = monaco;
    registerSqlCompletion(monaco);
    editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.Enter, () => void runRef.current());
    editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => saveRef.current());
    editor.onDidChangeCursorSelection(() => {
      const selection = editor.getSelection();
      if (selection && !selection.isEmpty()) {
        setSelectedText(editor.getModel()?.getValueInRange(selection) ?? '');
      } else {
        setSelectedText('');
      }
    });
  }

  // Shortcuts when focus is outside the editor (Monaco handles its own)
  function handleKeyDown(e: React.KeyboardEvent) {
    if ((e.target as HTMLElement).closest?.('.monaco-editor')) return;
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      void runQuery();
    }
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      handleSaveQuery();
    }
  }

  // Drag the divider to resize the editor and results panes
  function startResize(e: React.PointerEvent) {
    e.preventDefault();
    const container = splitContainerRef.current;
    if (!container) return;
    const rect = container.getBoundingClientRect();
    let latest = editorPct;
    const onMove = (ev: PointerEvent) => {
      latest = Math.min(85, Math.max(20, ((ev.clientY - rect.top) / rect.height) * 100));
      setEditorPct(latest);
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      try {
        localStorage.setItem(splitStorageKey, String(Math.round(latest)));
      } catch {}
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  }

  function resizeWithKeyboard(e: React.KeyboardEvent) {
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
    e.preventDefault();
    setEditorPct((pct) => Math.min(85, Math.max(20, pct + (e.key === 'ArrowUp' ? -5 : 5))));
  }

  // Filter queries
  const filteredQueries = queries.filter((q) => q.name.toLowerCase().includes(searchFilter.toLowerCase()));
  const favoriteQueries = filteredQueries.filter((q) => q.isFavorite);
  const privateQueries = filteredQueries.filter((q) => q.folder === 'private');
  const filteredHistory = searchFilter
    ? queryHistory.filter((h) => h.sql.toLowerCase().includes(searchFilter.toLowerCase()))
    : queryHistory;

  const isCurrentDirty = dirtyQueries[activeQueryId] ?? false;
  const roleOption = ROLE_OPTIONS.find((r) => r.value === role)!;

  return (
    <div
      ref={rootRef}
      className="flex flex-col h-[calc(100vh-3.5rem)] w-full overflow-hidden bg-background text-foreground"
      onKeyDown={handleKeyDown}
    >
      {/* ── Top Header / Tab Bar (wraps the actions onto a second row when space is short) ── */}
      <div className="flex min-h-10 shrink-0 flex-wrap items-center justify-between border-b border-border bg-muted/40 px-2 py-1 gap-x-2 gap-y-1 select-none">
        <div className="flex items-center gap-1 overflow-x-auto no-scrollbar flex-1 basis-32 min-w-0">
          <button
            onClick={() => setShowLeftSidebar(!showLeftSidebar)}
            className="flex h-7 w-7 items-center justify-center rounded border border-border bg-background text-muted-foreground hover:text-foreground hover:bg-muted transition-colors shrink-0 shadow-xs"
            title="Toggle SQL Editor sidebar"
            aria-label="Toggle SQL Editor sidebar"
          >
            <PanelLeft className="h-3.5 w-3.5" />
          </button>

          <div className="h-4 w-px bg-border mx-1 shrink-0" />

          {openTabIds.map((tabId) => {
            const query = queries.find((q) => q.id === tabId);
            if (!query) return null;
            const isActive = tabId === activeQueryId;
            const isDirty = dirtyQueries[tabId] ?? false;

            return (
              <div
                key={tabId}
                onClick={() => setActiveQueryId(tabId)}
                className={cn(
                  'group flex items-center gap-2 h-7 px-2.5 rounded-t text-xs cursor-pointer border transition-all shrink-0',
                  isActive
                    ? 'bg-background border-border border-b-transparent text-foreground font-medium shadow-xs'
                    : 'bg-transparent border-transparent text-muted-foreground hover:text-foreground hover:bg-muted/60',
                )}
              >
                <span className="rounded bg-muted px-1 py-0.2 text-[9px] font-mono text-muted-foreground font-bold tracking-wider">
                  SQL
                </span>
                <span className="truncate max-w-[150px] italic font-normal text-xs">{query.name}</span>
                <div className="flex items-center justify-center w-3.5 h-3.5 ml-0.5">
                  {isDirty ? <span className="h-1.5 w-1.5 rounded-full bg-amber-400 group-hover:hidden" /> : null}
                  <button
                    onClick={(e) => handleCloseTab(tabId, e)}
                    aria-label={`Close ${query.name}`}
                    className={cn(
                      'h-3.5 w-3.5 rounded flex items-center justify-center hover:bg-white/10 text-muted-foreground hover:text-foreground',
                      isDirty ? 'hidden group-hover:flex' : 'opacity-0 group-hover:opacity-100',
                    )}
                  >
                    <X className="h-2.5 w-2.5" />
                  </button>
                </div>
              </div>
            );
          })}

          <button
            onClick={handleCreateNewQuery}
            className="flex h-6 w-6 items-center justify-center rounded text-muted-foreground hover:text-foreground hover:bg-white/5 transition-colors shrink-0"
            title="Create new query"
            aria-label="Create new query"
          >
            <Plus className="h-3.5 w-3.5" />
          </button>
        </div>

        {/* Right action bar */}
        <div className="ml-auto flex items-center gap-1.5 sm:gap-2 shrink-0">
          <div className="hidden md:flex items-center gap-1.5 text-xs text-muted-foreground font-mono mr-1">
            {savedFeedback ? (
              <span className="flex items-center gap-1 text-emerald-400 text-[11px]">
                <Check className="h-3 w-3" /> Saved
              </span>
            ) : isCurrentDirty ? (
              <span className="flex items-center gap-1 text-amber-400 text-[11px]">
                <span className="h-1.5 w-1.5 rounded-full bg-amber-400" /> Unsaved
              </span>
            ) : (
              <span className="text-muted-foreground/60 text-[11px]">Saved</span>
            )}
          </div>

          {/* Role selector */}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                className={cn(
                  'flex items-center gap-1.5 rounded-md border px-2 sm:px-2.5 py-1 text-xs font-mono shadow-xs',
                  role === 'owner'
                    ? 'border-amber-500/40 bg-amber-500/5 text-amber-700 dark:text-amber-300'
                    : 'border-emerald-500/40 bg-emerald-500/5 text-emerald-700 dark:text-emerald-300',
                )}
                title={`Run as ${roleOption.label}: ${roleOption.description}`}
              >
                {role === 'owner' ? <ShieldAlert className="h-3.5 w-3.5" /> : <ShieldCheck className="h-3.5 w-3.5" />}
                <span className="hidden sm:inline text-muted-foreground">Role</span>
                <span>{roleOption.label}</span>
                <ChevronDown className="h-3 w-3 opacity-60" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-80">
              <DropdownMenuLabel className="text-xs">Run queries as</DropdownMenuLabel>
              <DropdownMenuRadioGroup value={role} onValueChange={(v) => setRole(v as SqlRoleMode)}>
                {ROLE_OPTIONS.map((option) => (
                  <DropdownMenuRadioItem key={option.value} value={option.value} className="items-start py-2">
                    <div>
                      <div className="font-mono text-xs font-semibold">{option.label}</div>
                      <div className="text-[11px] text-muted-foreground">{option.description}</div>
                    </div>
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
              <DropdownMenuSeparator />
              <p className="px-2 py-1.5 text-[11px] text-muted-foreground">
                anon and authenticated are for testing RLS policies. They are not a security boundary: a script can
                change its own role.
              </p>
            </DropdownMenuContent>
          </DropdownMenu>

          <Button
            variant="ghost"
            size="sm"
            onClick={handleSaveQuery}
            className="h-7 gap-1.5 px-2 sm:px-2.5 text-xs text-muted-foreground hover:text-foreground hover:bg-muted"
            title="Save query (Ctrl+S)"
          >
            <Save className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">Save</span>
            <span className="hidden lg:inline text-[10px] text-muted-foreground/60 font-mono">Ctrl S</span>
          </Button>

          <button
            onClick={() => void runQuery()}
            disabled={status === 'running'}
            title={selectedText.trim() ? 'Run the selected SQL (Ctrl+Enter)' : 'Run the script (Ctrl+Enter)'}
            className={cn(
              'flex items-center gap-1.5 rounded-md px-3 sm:px-3.5 py-1.5 text-xs font-semibold text-white shadow-xs transition-all',
              status === 'running'
                ? 'bg-emerald-700 opacity-60 cursor-not-allowed'
                : 'bg-emerald-600 hover:bg-emerald-500 active:scale-95',
            )}
          >
            {status === 'running' ? (
              <span className="h-3 w-3 animate-spin rounded-full border-2 border-white border-t-transparent" />
            ) : (
              <Play className="h-3.5 w-3.5 fill-white" />
            )}
            <span>{status === 'running' ? 'Running' : selectedText.trim() ? 'Run selected' : 'Run'}</span>
            <span className="hidden lg:inline rounded bg-emerald-700/80 px-1 py-0.2 text-[10px] font-mono text-emerald-100">
              Ctrl ↵
            </span>
          </button>
        </div>
      </div>

      {/* ── Main body ──────────────────────────────────────── */}
      <div className="relative flex flex-1 overflow-hidden">
        {showLeftSidebar && isNarrow && (
          <div
            className="absolute inset-0 z-20 bg-black/30"
            onClick={() => setShowLeftSidebar(false)}
            aria-hidden="true"
          />
        )}

        {showLeftSidebar && (
          <aside
            className={cn(
              'w-60 shrink-0 border-r border-border bg-sidebar flex flex-col overflow-hidden select-none',
              isNarrow && 'absolute inset-y-0 left-0 z-30 shadow-xl',
            )}
          >
            <div className="flex h-9 items-center justify-between px-3 border-b border-border/60">
              <span className="text-xs font-semibold tracking-wide text-foreground">SQL Editor</span>
              <button
                onClick={handleCreateNewQuery}
                className="flex h-5 w-5 items-center justify-center rounded text-muted-foreground hover:text-foreground hover:bg-muted"
                title="New query"
                aria-label="New query"
              >
                <Plus className="h-3.5 w-3.5" />
              </button>
            </div>

            <div className="p-2 border-b border-border/60 flex items-center gap-1.5">
              <div className="relative flex-1">
                <Search className="absolute left-2 top-2 h-3 w-3 text-muted-foreground/60" />
                <Input
                  value={searchFilter}
                  onChange={(e) => setSearchFilter(e.target.value)}
                  placeholder="Search queries..."
                  className="h-7 pl-6 pr-2 text-xs bg-background border-border font-mono"
                />
              </div>
            </div>

            <div className="flex-1 overflow-y-auto p-1.5 space-y-1 text-xs">
              {/* 1. SHARED */}
              <div>
                <button
                  onClick={() => setCollapsedGroups((prev) => ({ ...prev, shared: !prev.shared }))}
                  className="w-full flex items-center gap-1.5 px-2 py-1 text-[11px] font-semibold text-muted-foreground/70 uppercase tracking-wider hover:text-foreground transition-colors"
                >
                  {collapsedGroups.shared ? <ChevronRight className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />}
                  <span>SHARED</span>
                </button>
                {!collapsedGroups.shared && (
                  <div className="pl-4 py-1 text-[11px] text-muted-foreground/50 italic">No shared queries</div>
                )}
              </div>

              {/* 2. FAVORITES */}
              <div>
                <button
                  onClick={() => setCollapsedGroups((prev) => ({ ...prev, favorites: !prev.favorites }))}
                  className="w-full flex items-center gap-1.5 px-2 py-1 text-[11px] font-semibold text-muted-foreground/70 uppercase tracking-wider hover:text-foreground transition-colors"
                >
                  {collapsedGroups.favorites ? <ChevronRight className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />}
                  <span>FAVORITES</span>
                  {favoriteQueries.length > 0 && (
                    <span className="text-[10px] text-muted-foreground/60 ml-0.5">({favoriteQueries.length})</span>
                  )}
                </button>
                {!collapsedGroups.favorites && (
                  <div className="space-y-0.5 pl-2">
                    {favoriteQueries.length === 0 ? (
                      <div className="py-1 text-[11px] text-muted-foreground/50 italic pl-2">No favorites yet</div>
                    ) : (
                      favoriteQueries.map((q) => (
                        <div
                          key={q.id}
                          onClick={() => handleOpenQuery(q.id)}
                          className={cn(
                            'group flex items-center justify-between px-2 py-1 rounded text-xs cursor-pointer transition-colors',
                            activeQueryId === q.id
                              ? 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 font-medium'
                              : 'text-muted-foreground hover:text-foreground hover:bg-muted/60',
                          )}
                        >
                          <div className="flex items-center gap-2 truncate">
                            <span className="rounded bg-muted px-1 py-0.2 text-[8px] font-mono text-muted-foreground font-bold">
                              SQL
                            </span>
                            <span className="truncate">{q.name}</span>
                          </div>
                          <Star
                            onClick={(e) => handleToggleFavorite(q.id, e)}
                            className="h-3 w-3 fill-amber-400 text-amber-400 shrink-0"
                          />
                        </div>
                      ))
                    )}
                  </div>
                )}
              </div>

              {/* 3. PRIVATE */}
              <div>
                <button
                  onClick={() => setCollapsedGroups((prev) => ({ ...prev, private: !prev.private }))}
                  className="w-full flex items-center gap-1.5 px-2 py-1 text-[11px] font-semibold text-muted-foreground/70 uppercase tracking-wider hover:text-foreground transition-colors"
                >
                  {collapsedGroups.private ? <ChevronRight className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />}
                  <span>PRIVATE ({privateQueries.length})</span>
                </button>

                {!collapsedGroups.private && (
                  <div className="space-y-0.5 pl-1">
                    {privateQueries.map((q) => {
                      const isActive = activeQueryId === q.id;
                      const isEditing = editingTitleId === q.id;

                      return (
                        <div
                          key={q.id}
                          onClick={() => handleOpenQuery(q.id)}
                          onDoubleClick={(e) => handleStartRename(q, e)}
                          className={cn(
                            'group flex items-center justify-between px-2 py-1.5 rounded text-xs cursor-pointer transition-colors',
                            isActive
                              ? 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 font-medium'
                              : 'text-muted-foreground hover:text-foreground hover:bg-muted/60',
                          )}
                        >
                          <div className="flex items-center gap-2 truncate flex-1 min-w-0">
                            <span className="rounded bg-muted px-1 py-0.2 text-[8px] font-mono text-muted-foreground font-bold shrink-0">
                              SQL
                            </span>
                            {isEditing ? (
                              <input
                                autoFocus
                                value={editingTitleText}
                                onChange={(e) => setEditingTitleText(e.target.value)}
                                onBlur={handleFinishRename}
                                onClick={(e) => e.stopPropagation()}
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter') handleFinishRename();
                                  if (e.key === 'Escape') setEditingTitleId(null);
                                }}
                                className="h-5 px-1 bg-background text-foreground text-xs rounded border border-emerald-500 w-full outline-none"
                                aria-label="Query name"
                              />
                            ) : (
                              <span className="truncate italic font-normal">{q.name}</span>
                            )}
                          </div>

                          <div className="flex items-center gap-1 opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity shrink-0 ml-1">
                            <button
                              onClick={(e) => handleToggleFavorite(q.id, e)}
                              className="text-muted-foreground hover:text-amber-400"
                              title="Favorite"
                              aria-label="Favorite"
                            >
                              <Star className={cn('h-3 w-3', q.isFavorite && 'fill-amber-400 text-amber-400')} />
                            </button>
                            <button
                              onClick={(e) => handleStartRename(q, e)}
                              className="text-muted-foreground hover:text-foreground"
                              title="Rename"
                              aria-label="Rename"
                            >
                              <Edit2 className="h-2.5 w-2.5" />
                            </button>
                            {queries.length > 1 && (
                              <button
                                onClick={(e) => handleDeleteQuery(q.id, e)}
                                className="text-muted-foreground hover:text-destructive"
                                title="Delete query"
                                aria-label="Delete query"
                              >
                                <Trash2 className="h-2.5 w-2.5" />
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* 4. HISTORY */}
              <div>
                <div className="flex items-center justify-between">
                  <button
                    onClick={() => setCollapsedGroups((prev) => ({ ...prev, logs: !prev.logs }))}
                    className="flex flex-1 items-center gap-1.5 px-2 py-1 text-[11px] font-semibold text-muted-foreground/70 uppercase tracking-wider hover:text-foreground transition-colors"
                  >
                    {collapsedGroups.logs ? <ChevronRight className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />}
                    <span>HISTORY / LOGS</span>
                    {queryHistory.length > 0 && (
                      <span className="text-[10px] text-muted-foreground font-mono normal-case">({queryHistory.length})</span>
                    )}
                  </button>
                  {!collapsedGroups.logs && queryHistory.length > 0 && (
                    <button
                      onClick={clearHistory}
                      className="px-2 text-[10px] text-muted-foreground hover:text-destructive"
                      title="Clear history"
                    >
                      Clear
                    </button>
                  )}
                </div>
                {!collapsedGroups.logs && (
                  <div className="space-y-0.5 pl-2 mt-1">
                    {filteredHistory.length === 0 ? (
                      <div className="pl-2 py-1 text-[11px] text-muted-foreground/50 italic">No query history yet</div>
                    ) : (
                      filteredHistory.slice(0, 25).map((item) => {
                        const failed = item.status === 'error';
                        return (
                          <div
                            key={item.id}
                            onClick={() => openNewQuery(`History · ${firstLine(item.sql)}`, item.sql, 'h')}
                            className="group flex flex-col p-1.5 rounded hover:bg-muted/60 cursor-pointer transition-colors"
                            title={`${failed ? `Failed: ${item.error ?? ''}\n\n` : ''}${item.sql.slice(0, 500)}\n\nClick to open in a new tab`}
                          >
                            <div className="flex items-center justify-between text-[10px] text-muted-foreground">
                              <span
                                className={cn(
                                  'flex items-center gap-1 font-mono font-semibold',
                                  failed ? 'text-destructive' : 'text-emerald-500',
                                )}
                              >
                                {failed ? <CircleAlert className="h-3 w-3" /> : <CircleCheck className="h-3 w-3" />}
                                {failed
                                  ? 'error'
                                  : `${item.rowCount} rows · ${Math.round(item.durationMs)}ms`}
                                {item.role && item.role !== 'owner' && <span className="font-normal">· {item.role}</span>}
                              </span>
                              <span>
                                {new Date(item.executedAt).toLocaleTimeString([], {
                                  hour: '2-digit',
                                  minute: '2-digit',
                                  second: '2-digit',
                                })}
                              </span>
                            </div>
                            <span className="font-mono text-[11px] text-foreground/80 truncate mt-0.5">
                              {item.sql.replace(/\s+/g, ' ').slice(0, 60)}
                            </span>
                          </div>
                        );
                      })
                    )}
                  </div>
                )}
              </div>

              {/* Templates */}
              <div className="pt-4 border-t border-border/40">
                <span className="px-2 py-1 text-[10px] font-semibold text-muted-foreground/60 uppercase tracking-wider block">
                  TEMPLATES
                </span>
                <div className="space-y-0.5 mt-1">
                  {TEMPLATES.map((t) => (
                    <button
                      key={t.id}
                      onClick={() => openNewQuery(t.name, t.sql, 't')}
                      className="w-full flex items-center gap-2 px-2 py-1.5 rounded text-xs text-muted-foreground hover:text-foreground hover:bg-muted/60 transition-colors text-left truncate"
                    >
                      <Sparkles className="h-3 w-3 shrink-0 text-amber-500" />
                      <span className="truncate">{t.name}</span>
                    </button>
                  ))}
                </div>
              </div>
            </div>
          </aside>
        )}

        {/* Editor and results, split by a draggable divider */}
        <div ref={splitContainerRef} className="flex flex-1 min-w-0 flex-col overflow-hidden">
          <div className="min-h-[120px] overflow-hidden bg-background" style={{ height: `${editorPct}%` }}>
            <MonacoEditor
              height="100%"
              language="sql"
              value={sqlCode}
              onChange={handleCodeChange}
              onMount={handleEditorMount}
              theme={resolvedTheme === 'light' ? 'vs' : 'vs-dark'}
              options={{
                minimap: { enabled: false },
                fontSize: 13,
                fontFamily: 'Consolas, "Fira Code", monospace',
                lineNumbers: 'on',
                scrollBeyondLastLine: false,
                wordWrap: 'on',
                tabSize: 2,
                insertSpaces: true,
                autoIndent: 'full',
                renderLineHighlight: 'line',
                smoothScrolling: true,
                cursorBlinking: 'smooth',
                padding: { top: 10, bottom: 10 },
                lineNumbersMinChars: 3,
                folding: true,
                automaticLayout: true,
                fixedOverflowWidgets: true,
                quickSuggestions: { other: true, comments: false, strings: false },
                suggestOnTriggerCharacters: true,
                acceptSuggestionOnEnter: 'smart',
                tabCompletion: 'on',
                bracketPairColorization: { enabled: true },
                matchBrackets: 'always',
              }}
            />
          </div>

          <div
            role="separator"
            aria-orientation="horizontal"
            aria-label="Resize editor and results"
            aria-valuenow={Math.round(editorPct)}
            aria-valuemin={20}
            aria-valuemax={85}
            tabIndex={0}
            onPointerDown={startResize}
            onKeyDown={resizeWithKeyboard}
            className="group relative h-1.5 shrink-0 cursor-row-resize border-y border-border bg-muted/40 hover:bg-emerald-500/20 focus:outline-none focus-visible:bg-emerald-500/30"
          >
            <div className="absolute left-1/2 top-1/2 h-0.5 w-8 -translate-x-1/2 -translate-y-1/2 rounded bg-muted-foreground/30 group-hover:bg-emerald-500/60" />
          </div>

          <div className="min-h-[140px] flex-1 overflow-hidden">
            <ResultsPanel
              status={status}
              result={result}
              error={runError}
              runningSince={runningSince}
              onRevealLocation={revealLocation}
            />
          </div>
        </div>
      </div>
    </div>
  );
}
