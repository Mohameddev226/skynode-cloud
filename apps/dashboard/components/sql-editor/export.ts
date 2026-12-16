import type { SqlColumn } from './types';

const JSON_TYPES = new Set(['json', 'jsonb']);

/** Text shown for a cell value (NULL is handled by the caller). */
export function cellToText(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

/** RFC 4180 CSV: CRLF line breaks, fields quoted when they contain a comma, quote or line break. */
export function toCsv(columns: SqlColumn[], rows: unknown[][]): string {
  const field = (text: string) => (/[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text);
  const lines = [columns.map((c) => field(c.name)).join(',')];
  for (const row of rows) {
    lines.push(columns.map((_, i) => field(cellToText(row[i]))).join(','));
  }
  return lines.join('\r\n');
}

/** Tab-separated text, which pastes into spreadsheets as cells. */
export function toTsv(columns: SqlColumn[], rows: unknown[][]): string {
  const field = (text: string) => text.replace(/[\t\r\n]+/g, ' ');
  return [columns.map((c) => field(c.name)).join('\t')]
    .concat(rows.map((row) => columns.map((_, i) => field(cellToText(row[i]))).join('\t')))
    .join('\n');
}

/**
 * JSON array of objects. json/jsonb values are parsed into JSON; everything else keeps the
 * value the API returned (int8 and numeric stay strings so no precision is lost). Duplicate
 * column names get a numeric suffix so no value is dropped.
 */
export function toJson(columns: SqlColumn[], rows: unknown[][]): string {
  const seen = new Map<string, number>();
  const keys = columns.map((c) => {
    const count = (seen.get(c.name) ?? 0) + 1;
    seen.set(c.name, count);
    return count === 1 ? c.name : `${c.name}_${count}`;
  });
  const objects = rows.map((row) => {
    const obj: Record<string, unknown> = {};
    columns.forEach((col, i) => {
      let value = row[i] ?? null;
      if (typeof value === 'string' && JSON_TYPES.has(col.type)) {
        try {
          value = JSON.parse(value);
        } catch {
          // keep the text
        }
      }
      obj[keys[i]!] = value;
    });
    return obj;
  });
  return JSON.stringify(objects, null, 2);
}

export function downloadFile(content: string, filename: string, type: string): void {
  const blob = new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

export async function copyToClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // Fallback for browsers/contexts without the async clipboard API.
    try {
      const area = document.createElement('textarea');
      area.value = text;
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.appendChild(area);
      area.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(area);
      return ok;
    } catch {
      return false;
    }
  }
}

export function exportFilename(extension: string): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  return `query-results-${stamp}.${extension}`;
}
