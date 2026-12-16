import {
  offsetToLineColumn,
  parseCommandTag,
  pgPositionToOffset,
  previewSql,
  splitSqlStatements,
  statementIndexAtOffset,
} from './sql-text.util';

const texts = (sql: string) => splitSqlStatements(sql).map((s) => sql.slice(s.start, s.end));

describe('splitSqlStatements', () => {
  it('splits on top-level semicolons and keeps offsets into the original text', () => {
    const sql = 'SELECT 1;\n  INSERT INTO t VALUES (1);\nSELECT 2';
    const spans = splitSqlStatements(sql);
    expect(spans.map((s) => s.index)).toEqual([0, 1, 2]);
    expect(texts(sql)).toEqual(['SELECT 1', 'INSERT INTO t VALUES (1)', 'SELECT 2']);
    expect(spans[1]!.start).toBe(sql.indexOf('INSERT'));
  });

  it('ignores semicolons inside strings, identifiers, dollar quotes and comments', () => {
    const sql = [
      "SELECT 'a;b', E'it\\'s; fine', \"odd;name\" FROM t;",
      'CREATE FUNCTION f() RETURNS int AS $body$ SELECT 1; $body$ LANGUAGE sql;',
      'DO $$ BEGIN PERFORM 1; END $$;',
      '-- comment; not a statement',
      '/* block ; /* nested ; */ still comment ; */ SELECT 3;',
    ].join('\n');
    expect(texts(sql)).toEqual([
      "SELECT 'a;b', E'it\\'s; fine', \"odd;name\" FROM t",
      'CREATE FUNCTION f() RETURNS int AS $body$ SELECT 1; $body$ LANGUAGE sql',
      'DO $$ BEGIN PERFORM 1; END $$',
      'SELECT 3',
    ]);
  });

  it("handles doubled quotes in standard strings ('it''s')", () => {
    expect(texts("SELECT 'it''s;'; SELECT 2")).toEqual(["SELECT 'it''s;'", 'SELECT 2']);
  });

  it('skips statements made only of comments or whitespace', () => {
    expect(splitSqlStatements('-- only a comment\n;  ; /* x */ ;')).toEqual([]);
    expect(texts(';;SELECT 1;;')).toEqual(['SELECT 1']);
  });

  it('does not split inside parentheses (CREATE RULE ... DO (a; b))', () => {
    const sql = 'CREATE RULE r AS ON INSERT TO t DO ALSO (INSERT INTO a VALUES (1); INSERT INTO b VALUES (2)); SELECT 1';
    expect(texts(sql)).toHaveLength(2);
  });

  it('keeps BEGIN ATOMIC ... END routine bodies together', () => {
    const sql =
      'CREATE OR REPLACE FUNCTION f() RETURNS int LANGUAGE sql BEGIN ATOMIC SELECT 1; SELECT CASE WHEN true THEN 2 END; END; SELECT 3';
    expect(texts(sql)).toEqual([
      'CREATE OR REPLACE FUNCTION f() RETURNS int LANGUAGE sql BEGIN ATOMIC SELECT 1; SELECT CASE WHEN true THEN 2 END; END',
      'SELECT 3',
    ]);
  });

  it('does not treat a transaction BEGIN as a routine body', () => {
    expect(texts('BEGIN; SELECT 1; COMMIT;')).toEqual(['BEGIN', 'SELECT 1', 'COMMIT']);
  });

  it('treats a$b$ as an identifier, not a dollar quote', () => {
    expect(texts('SELECT a$b$; SELECT 2')).toEqual(['SELECT a$b$', 'SELECT 2']);
  });

  it('does not treat $1 parameters as dollar quotes', () => {
    expect(texts('SELECT $1; SELECT 2')).toEqual(['SELECT $1', 'SELECT 2']);
  });

  it('returns the rest of the text for an unterminated string', () => {
    expect(texts("SELECT 'unterminated; SELECT 2")).toEqual(["SELECT 'unterminated; SELECT 2"]);
  });
});

describe('pgPositionToOffset / offsetToLineColumn', () => {
  it('maps a 1-based character position to line and column', () => {
    const sql = 'SELECT 1;\nSELEC 2;';
    const offset = pgPositionToOffset(sql, 11); // "SELEC" starts at character 11
    expect(sql.slice(offset, offset + 5)).toBe('SELEC');
    expect(offsetToLineColumn(sql, offset)).toEqual({ line: 2, column: 1 });
  });

  it('counts characters outside the BMP (emoji) as one character, like PostgreSQL', () => {
    const sql = "SELECT '😀', bad_col";
    // PostgreSQL counts 😀 as one character; JavaScript strings use two code units for it.
    const pgPosition = Array.from(sql).indexOf('b') + 1;
    const offset = pgPositionToOffset(sql, pgPosition);
    expect(sql.slice(offset, offset + 7)).toBe('bad_col');
    expect(offsetToLineColumn(sql, offset)).toEqual({ line: 1, column: offset + 1 });
  });

  it('clamps out-of-range positions', () => {
    expect(pgPositionToOffset('abc', 0)).toBe(0);
    expect(pgPositionToOffset('abc', 99)).toBe(3);
    expect(offsetToLineColumn('a\nb', 99)).toEqual({ line: 2, column: 2 });
  });
});

describe('statementIndexAtOffset', () => {
  it('finds the statement containing an offset, or the next one', () => {
    const sql = 'SELECT 1;   SELECT 2;';
    const spans = splitSqlStatements(sql);
    expect(statementIndexAtOffset(spans, 0)).toBe(0);
    expect(statementIndexAtOffset(spans, 10)).toBe(1); // whitespace before statement 2
    expect(statementIndexAtOffset(spans, sql.indexOf('2'))).toBe(1);
    expect(statementIndexAtOffset(spans, 1000)).toBe(1);
    expect(statementIndexAtOffset([], 0)).toBeNull();
  });
});

describe('parseCommandTag', () => {
  it.each([
    ['SELECT 5', 'SELECT', 5],
    ['INSERT 0 3', 'INSERT', 3],
    ['UPDATE 2', 'UPDATE', 2],
    ['DELETE 0', 'DELETE', 0],
    ['MERGE 4', 'MERGE', 4],
    ['COPY 10', 'COPY', 10],
    ['CREATE TABLE', 'CREATE TABLE', null],
    ['ALTER TABLE', 'ALTER TABLE', null],
    ['START TRANSACTION', 'START TRANSACTION', null],
  ])('%s → %s / %s', (tag, command, rowCount) => {
    expect(parseCommandTag(tag)).toEqual({ command, rowCount });
  });

  it('handles a missing tag', () => {
    expect(parseCommandTag(null)).toEqual({ command: null, rowCount: null });
  });
});

describe('previewSql', () => {
  it('collapses whitespace and truncates', () => {
    expect(previewSql('SELECT\n   *\n FROM t')).toBe('SELECT * FROM t');
    expect(previewSql('x'.repeat(300), 10)).toBe(`${'x'.repeat(9)}…`);
  });
});
