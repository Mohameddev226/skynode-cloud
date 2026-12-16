/**
 * SQL text helpers for the SQL editor.
 *
 * PostgreSQL itself splits and executes the script (simple-query protocol), so these
 * helpers never decide what runs. They only label results and map error positions back
 * to a statement, line and column. A wrong split can therefore only affect labels.
 */

export interface SqlStatementSpan {
  /** 0-based index among non-empty statements. */
  index: number;
  /** UTF-16 offset of the first significant character (comments/whitespace skipped). */
  start: number;
  /** UTF-16 offset just past the last significant character (semicolon excluded). */
  end: number;
}

const isIdentStart = (ch: string | undefined) => ch !== undefined && /[A-Za-z_\u0080-￿]/.test(ch);
const isIdentChar = (ch: string | undefined) => ch !== undefined && /[A-Za-z0-9_$\u0080-￿]/.test(ch);
const DOLLAR_TAG = /^\$([A-Za-z_\u0080-￿][A-Za-z0-9_\u0080-￿]*)?\$/;

/**
 * Splits a script into statement spans the way psql does: semicolons inside strings,
 * quoted identifiers, dollar quotes, comments, parentheses, and `BEGIN ATOMIC ... END`
 * routine bodies do not end a statement. Statements made only of comments are skipped,
 * matching PostgreSQL, which produces no result for them.
 */
export function splitSqlStatements(sql: string): SqlStatementSpan[] {
  const spans: SqlStatementSpan[] = [];
  const n = sql.length;
  let i = 0;
  let first = -1;
  let lastEnd = -1;
  let parenDepth = 0;
  let beginDepth = 0;
  let words: string[] = [];

  const markSignificant = (from: number, to: number) => {
    if (first < 0) first = from;
    lastEnd = to;
  };
  const isRoutineDefinition = () =>
    words[0] === 'CREATE' &&
    (words[1] === 'FUNCTION' ||
      words[1] === 'PROCEDURE' ||
      (words[1] === 'OR' && words[2] === 'REPLACE' && (words[3] === 'FUNCTION' || words[3] === 'PROCEDURE')));
  const endStatement = () => {
    if (first >= 0) spans.push({ index: spans.length, start: first, end: lastEnd });
    first = -1;
    lastEnd = -1;
    parenDepth = 0;
    beginDepth = 0;
    words = [];
  };

  while (i < n) {
    const ch = sql.charAt(i);
    const next = sql.charAt(i + 1);

    if (/\s/.test(ch)) {
      i++;
      continue;
    }

    // -- line comment
    if (ch === '-' && next === '-') {
      const nl = sql.indexOf('\n', i + 2);
      i = nl < 0 ? n : nl + 1;
      continue;
    }

    // /* block comment */ (PostgreSQL allows nesting)
    if (ch === '/' && next === '*') {
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
        if (sql[i] === '/' && sql[i + 1] === '*') {
          depth++;
          i += 2;
        } else if (sql[i] === '*' && sql[i + 1] === '/') {
          depth--;
          i += 2;
        } else {
          i++;
        }
      }
      continue;
    }

    // 'string', E'string with \' escapes', U&'...', B'...', X'...'
    if (ch === "'") {
      const prev = sql[i - 1];
      const prevPrev = sql[i - 2];
      const backslashEscapes =
        (prev === 'E' || prev === 'e') && (prevPrev === undefined || !isIdentChar(prevPrev));
      const startAt = i;
      i++;
      while (i < n) {
        if (backslashEscapes && sql[i] === '\\') {
          i += 2;
          continue;
        }
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      markSignificant(startAt, Math.min(i, n));
      continue;
    }

    // "quoted identifier"
    if (ch === '"') {
      const startAt = i;
      i++;
      while (i < n) {
        if (sql[i] === '"') {
          if (sql[i + 1] === '"') {
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      markSignificant(startAt, Math.min(i, n));
      continue;
    }

    // $tag$ dollar-quoted string $tag$ (not when glued to an identifier, e.g. a$b$)
    if (ch === '$' && (i === 0 || !isIdentChar(sql[i - 1]))) {
      const match = DOLLAR_TAG.exec(sql.slice(i, i + 256));
      if (match) {
        const tag = match[0];
        const close = sql.indexOf(tag, i + tag.length);
        const endAt = close < 0 ? n : close + tag.length;
        markSignificant(i, endAt);
        i = endAt;
        continue;
      }
    }

    if (isIdentStart(ch)) {
      const startAt = i;
      i++;
      while (i < n && isIdentChar(sql[i])) i++;
      const word = sql.slice(startAt, i).toUpperCase();
      if (words.length < 4) words.push(word);
      if (parenDepth === 0 && isRoutineDefinition()) {
        if (word === 'BEGIN') beginDepth++;
        else if (word === 'CASE' && beginDepth > 0) beginDepth++;
        else if (word === 'END' && beginDepth > 0) beginDepth--;
      }
      markSignificant(startAt, i);
      continue;
    }

    if (ch === '(') parenDepth++;
    else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === ';' && parenDepth === 0 && beginDepth === 0) {
      endStatement();
      i++;
      continue;
    }

    // Any other token character (numbers, operators, punctuation) is significant.
    markSignificant(i, i + 1);
    i++;
  }

  endStatement();
  return spans;
}

/**
 * Converts a PostgreSQL error position (1-based, counted in characters, i.e. Unicode code
 * points) into a 0-based UTF-16 offset into the same string.
 */
export function pgPositionToOffset(sql: string, position: number): number {
  if (!Number.isFinite(position) || position <= 1) return 0;
  let offset = 0;
  let chars = 0;
  while (offset < sql.length && chars < position - 1) {
    const code = sql.charCodeAt(offset);
    // Skip both halves of a surrogate pair as one character.
    offset += code >= 0xd800 && code <= 0xdbff && offset + 1 < sql.length ? 2 : 1;
    chars++;
  }
  return Math.min(offset, sql.length);
}

/** 1-based line and 1-based UTF-16 column (what Monaco uses) of a 0-based offset. */
export function offsetToLineColumn(sql: string, offset: number): { line: number; column: number } {
  const clamped = Math.max(0, Math.min(offset, sql.length));
  let line = 1;
  let lineStart = 0;
  for (let k = 0; k < clamped; k++) {
    if (sql.charCodeAt(k) === 10) {
      line++;
      lineStart = k + 1;
    }
  }
  return { line, column: clamped - lineStart + 1 };
}

/** Index of the statement containing the offset, or the nearest following statement. */
export function statementIndexAtOffset(spans: SqlStatementSpan[], offset: number): number | null {
  if (spans.length === 0) return null;
  for (const span of spans) {
    if (offset < span.end) return span.index;
  }
  return spans[spans.length - 1]?.index ?? null;
}

/** Parsed CommandComplete tag, e.g. "INSERT 0 3" → { command: 'INSERT', rowCount: 3 }. */
export function parseCommandTag(tag: string | null | undefined): {
  command: string | null;
  rowCount: number | null;
} {
  if (!tag) return { command: null, rowCount: null };
  const parts = tag.trim().split(/\s+/);
  const words: string[] = [];
  let k = 0;
  while (k < parts.length && !/^\d+$/.test(parts[k] ?? '')) words.push(parts[k++] ?? '');
  const command = words.join(' ') || null;
  const numbers = parts.slice(k).filter((p) => /^\d+$/.test(p));
  const counted = new Set(['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'MERGE', 'FETCH', 'MOVE', 'COPY']);
  const rowCount =
    command && counted.has(command) && numbers.length > 0 ? Number(numbers[numbers.length - 1]) : null;
  return { command, rowCount };
}

/** Collapses whitespace and truncates statement text for labels. */
export function previewSql(sql: string, max = 200): string {
  const flat = sql.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}
