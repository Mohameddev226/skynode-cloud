import type { Connection } from 'pg';
import { CappedQueryLimits, CappedSimpleQuery } from './capped-query';

const limits = (overrides: Partial<CappedQueryLimits> = {}): CappedQueryLimits => ({
  maxRowsPerResult: 100,
  maxRetainedChars: 1_000_000,
  maxScannedRows: 1_000,
  maxScannedChars: 1_000_000,
  ...overrides,
});

const fakeConnection = () => {
  const conn = { query: jest.fn(), sendCopyFail: jest.fn() };
  return { conn, asPg: conn as unknown as Connection };
};

const rowDescription = (...names: Array<[string, number]>) => ({
  fields: names.map(([name, dataTypeID]) => ({ name, dataTypeID })),
});

describe('CappedSimpleQuery', () => {
  it('sends the whole script with the simple-query protocol', () => {
    const { conn, asPg } = fakeConnection();
    const q = new CappedSimpleQuery('SELECT 1; SELECT 2', limits());
    expect(q.submit(asPg)).toBeNull();
    expect(conn.query).toHaveBeenCalledWith('SELECT 1; SELECT 2');
  });

  it('collects one result per statement, in order', async () => {
    const q = new CappedSimpleQuery('…', limits());
    q.handleRowDescription(rowDescription(['id', 23], ['name', 25]));
    q.handleDataRow({ fields: ['1', 'a'] });
    q.handleDataRow({ fields: ['2', null] });
    q.handleCommandComplete({ text: 'SELECT 2' });
    q.handleCommandComplete({ text: 'INSERT 0 5' });
    q.handleReadyForQuery();

    const outcome = await q.done;
    expect(outcome.error).toBeNull();
    expect(outcome.results).toEqual([
      {
        commandTag: 'SELECT 2',
        fields: [
          { name: 'id', dataTypeID: 23 },
          { name: 'name', dataTypeID: 25 },
        ],
        rows: [
          ['1', 'a'],
          ['2', null],
        ],
        receivedRows: 2,
        truncated: false,
        copyOutput: false,
      },
      { commandTag: 'INSERT 0 5', fields: null, rows: [], receivedRows: 0, truncated: false, copyOutput: false },
    ]);
  });

  it('keeps only maxRowsPerResult rows but counts all of them', async () => {
    const q = new CappedSimpleQuery('…', limits({ maxRowsPerResult: 2 }));
    q.handleRowDescription(rowDescription(['n', 23]));
    for (let i = 0; i < 5; i++) q.handleDataRow({ fields: [String(i)] });
    q.handleCommandComplete({ text: 'SELECT 5' });
    q.handleReadyForQuery();

    const [result] = (await q.done).results;
    expect(result!.rows).toEqual([['0'], ['1']]);
    expect(result!.receivedRows).toBe(5);
    expect(result!.truncated).toBe(true);
  });

  it('stops retaining rows once the character budget is used', async () => {
    const q = new CappedSimpleQuery('…', limits({ maxRetainedChars: 25 }));
    q.handleRowDescription(rowDescription(['t', 25]));
    q.handleDataRow({ fields: ['x'.repeat(10)] });
    q.handleDataRow({ fields: ['y'.repeat(10)] });
    q.handleDataRow({ fields: ['z'.repeat(10)] });
    q.handleCommandComplete({ text: 'SELECT 3' });
    q.handleReadyForQuery();

    const [result] = (await q.done).results;
    expect(result!.rows).toHaveLength(2);
    expect(result!.truncated).toBe(true);
  });

  it('calls onBudgetExceeded once when the scan budget is exceeded', async () => {
    const onBudgetExceeded = jest.fn();
    const q = new CappedSimpleQuery('…', limits({ maxScannedRows: 3 }), onBudgetExceeded);
    q.handleRowDescription(rowDescription(['n', 23]));
    for (let i = 0; i < 10; i++) q.handleDataRow({ fields: [String(i)] });
    q.handleError(Object.assign(new Error('canceling statement due to user request'), { code: '57014' }));

    const outcome = await q.done;
    expect(onBudgetExceeded).toHaveBeenCalledTimes(1);
    expect(outcome.budgetExceeded).toBe(true);
  });

  it('resolves with the error and leaves out the failed statement', async () => {
    const q = new CappedSimpleQuery('…', limits());
    q.handleCommandComplete({ text: 'CREATE TABLE' });
    q.handleRowDescription(rowDescription(['n', 23]));
    q.handleDataRow({ fields: ['1'] });
    const error = Object.assign(new Error('division by zero'), { code: '22012' });
    q.handleError(error);
    q.handleReadyForQuery(); // must not override the error

    const outcome = await q.done;
    expect(outcome.error).toBe(error);
    expect(outcome.results.map((r) => r.commandTag)).toEqual(['CREATE TABLE']);
  });

  it('refuses COPY FROM STDIN', async () => {
    const { conn, asPg } = fakeConnection();
    const q = new CappedSimpleQuery('…', limits());
    q.handleCopyInResponse(asPg);
    q.handleError(Object.assign(new Error('COPY from stdin failed'), { code: '57014' }));

    expect(conn.sendCopyFail).toHaveBeenCalledWith('COPY FROM STDIN is not supported in the SQL editor');
    expect((await q.done).copyInRejected).toBe(true);
  });

  it('returns COPY TO STDOUT output as text rows', async () => {
    const q = new CappedSimpleQuery('…', limits());
    q.handleCopyData({ chunk: Buffer.from('1\ta\n') });
    q.handleCopyData({ chunk: Buffer.from('2\tb\n') });
    q.handleCommandComplete({ text: 'COPY 2' });
    q.handleReadyForQuery();

    const [result] = (await q.done).results;
    expect(result!.copyOutput).toBe(true);
    expect(result!.fields).toEqual([{ name: 'copy_output', dataTypeID: 25 }]);
    expect(result!.rows).toEqual([['1\ta'], ['2\tb']]);
  });
});
