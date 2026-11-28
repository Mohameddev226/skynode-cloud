import { BadRequestException } from '@nestjs/common';

export interface RelationSelect {
  alias: string;
  targetTable: string;
  fkHint: string | null;
  columns: string[];
  relations: RelationSelect[];
}

export interface ParsedSelect {
  baseColumns: string[];
  relations: RelationSelect[];
}

export interface ForeignKeyEdge {
  constraint_name: string;
  src_schema: string;
  src_table: string;
  src_col: string;
  ref_schema: string;
  ref_table: string;
  ref_col: string;
}

const MAX_EMBED_DEPTH = 2;

export function assertSafeSqlIdent(name: string): string {
  if (!name || !/^[a-zA-Z0-9_]+$/.test(name)) {
    throw new BadRequestException(`Invalid identifier: ${name}`);
  }
  return name;
}

export function splitTopLevelComma(input: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth < 0) {
        throw new BadRequestException('Unbalanced parentheses in select parameter');
      }
    } else if (ch === ',' && depth === 0) {
      const slice = input.slice(start, i).trim();
      if (slice) parts.push(slice);
      start = i + 1;
    }
  }

  if (depth !== 0) {
    throw new BadRequestException('Unbalanced parentheses in select parameter');
  }

  const tail = input.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function parseSelectInternal(selectStr: string, depth: number): ParsedSelect {
  const tokens = splitTopLevelComma(selectStr);
  const baseColumns: string[] = [];
  const relations: RelationSelect[] = [];

  for (const token of tokens) {
    const parenIdx = token.indexOf('(');
    if (parenIdx === -1) {
      if (token === '*') {
        baseColumns.push('*');
      } else {
        baseColumns.push(assertSafeSqlIdent(token));
      }
      continue;
    }

    if (depth >= MAX_EMBED_DEPTH) {
      throw new BadRequestException(
        `Maximum relation embedding depth (${MAX_EMBED_DEPTH}) exceeded`,
      );
    }

    if (!token.endsWith(')')) {
      throw new BadRequestException(`Malformed relation projection: ${token}`);
    }

    const head = token.slice(0, parenIdx).trim();
    const inner = token.slice(parenIdx + 1, -1).trim();
    if (!head || !inner) {
      throw new BadRequestException(`Empty relation name or column list in: ${token}`);
    }

    // Supports:
    //   stations(id,name)
    //   station:stations(id,name)
    //   stations!station_id(id,name)
    //   station:stations!station_id(id,name)
    let alias = head;
    let tableAndHint = head;
    const colonIdx = head.indexOf(':');
    if (colonIdx !== -1) {
      alias = assertSafeSqlIdent(head.slice(0, colonIdx).trim());
      tableAndHint = head.slice(colonIdx + 1).trim();
    }

    let targetTable = tableAndHint;
    let fkHint: string | null = null;
    const bangIdx = tableAndHint.indexOf('!');
    if (bangIdx !== -1) {
      targetTable = tableAndHint.slice(0, bangIdx).trim();
      fkHint = assertSafeSqlIdent(tableAndHint.slice(bangIdx + 1).trim());
    }

    const safeTargetTable = assertSafeSqlIdent(targetTable);
    const safeAlias = assertSafeSqlIdent(colonIdx !== -1 ? alias : safeTargetTable);

    const parsedInner = parseSelectInternal(inner, depth + 1);
    relations.push({
      alias: safeAlias,
      targetTable: safeTargetTable,
      fkHint,
      columns: parsedInner.baseColumns.length > 0 ? parsedInner.baseColumns : ['*'],
      relations: parsedInner.relations,
    });
  }

  return {
    baseColumns: baseColumns.length > 0 ? baseColumns : ['*'],
    relations,
  };
}

export function parseSelectClause(selectStr?: string): ParsedSelect {
  if (!selectStr || !selectStr.trim() || selectStr.trim() === '*') {
    return { baseColumns: ['*'], relations: [] };
  }
  return parseSelectInternal(selectStr.trim(), 0);
}

export function resolveForeignKeyEdge(
  edges: ForeignKeyEdge[],
  fromSchema: string,
  fromTable: string,
  targetTable: string,
  fkHint: string | null,
): {
  direction: 'many_to_one' | 'one_to_many';
  targetSchema: string;
  targetTable: string;
  fromColumn: string;
  targetColumn: string;
} {
  // Forward FK: fromTable.src_col -> targetTable.ref_col (many-to-one)
  const forward = edges.filter(
    (e) =>
      e.src_schema === fromSchema &&
      e.src_table === fromTable &&
      e.ref_table === targetTable &&
      (!fkHint || e.src_col === fkHint || e.constraint_name === fkHint),
  );
  if (forward.length > 0) {
    const fk = forward[0]!;
    return {
      direction: 'many_to_one',
      targetSchema: fk.ref_schema,
      targetTable: fk.ref_table,
      fromColumn: fk.src_col,
      targetColumn: fk.ref_col,
    };
  }

  // Reverse FK: targetTable.src_col -> fromTable.ref_col (one-to-many)
  const reverse = edges.filter(
    (e) =>
      e.ref_schema === fromSchema &&
      e.ref_table === fromTable &&
      e.src_table === targetTable &&
      (!fkHint || e.src_col === fkHint || e.constraint_name === fkHint),
  );
  if (reverse.length > 0) {
    const fk = reverse[0]!;
    return {
      direction: 'one_to_many',
      targetSchema: fk.src_schema,
      targetTable: fk.src_table,
      fromColumn: fk.ref_col,
      targetColumn: fk.src_col,
    };
  }

  throw new BadRequestException(
    fkHint
      ? `No foreign key relationship "${fkHint}" found between "${fromTable}" and "${targetTable}"`
      : `No foreign key relationship found between "${fromTable}" and "${targetTable}"`,
  );
}

export function buildJsonObjectSql(
  tableAlias: string,
  columns: string[],
  nestedSubqueries: Array<{ alias: string; sql: string }>,
): string {
  const safeAlias = assertSafeSqlIdent(tableAlias);
  const includeAll = columns.includes('*');

  const extraPairs: string[] = [];
  for (const sub of nestedSubqueries) {
    extraPairs.push(`'${assertSafeSqlIdent(sub.alias)}', ${sub.sql}`);
  }

  if (includeAll) {
    const baseJson = `to_jsonb("${safeAlias}")`;
    if (extraPairs.length === 0) return baseJson;
    return `(${baseJson} || jsonb_build_object(${extraPairs.join(', ')}))`;
  }

  const colPairs: string[] = [];
  for (const col of columns) {
    const safeCol = assertSafeSqlIdent(col);
    colPairs.push(`'${safeCol}', "${safeAlias}"."${safeCol}"`);
  }

  const allPairs = [...colPairs, ...extraPairs];
  if (allPairs.length === 0) {
    return `to_jsonb("${safeAlias}")`;
  }

  // Split into <= 40 key/value chunks to stay well below PostgreSQL's 100-argument function limit
  const chunks: string[] = [];
  for (let i = 0; i < allPairs.length; i += 40) {
    chunks.push(`jsonb_build_object(${allPairs.slice(i, i + 40).join(', ')})`);
  }
  return chunks.length === 1 ? chunks[0]! : `(${chunks.join(' || ')})`;
}
