import { BUILTIN_PG_TYPES, convertPgTextValue } from './pg-types';

describe('convertPgTextValue', () => {
  it('keeps NULL as null', () => {
    expect(convertPgTextValue(23, null)).toBeNull();
  });

  it('converts booleans', () => {
    expect(convertPgTextValue(16, 't')).toBe(true);
    expect(convertPgTextValue(16, 'f')).toBe(false);
  });

  it('converts int2/int4/oid/float4/float8 when exact', () => {
    expect(convertPgTextValue(21, '-7')).toBe(-7);
    expect(convertPgTextValue(23, '2147483647')).toBe(2147483647);
    expect(convertPgTextValue(26, '16384')).toBe(16384);
    expect(convertPgTextValue(701, '0.1')).toBe(0.1);
  });

  it('keeps float special values and -0 as text', () => {
    expect(convertPgTextValue(701, 'NaN')).toBe('NaN');
    expect(convertPgTextValue(701, 'Infinity')).toBe('Infinity');
    expect(convertPgTextValue(701, '-0')).toBe('-0');
  });

  it('keeps int8, numeric, json and other types as exact text', () => {
    expect(convertPgTextValue(20, '9007199254740993')).toBe('9007199254740993');
    expect(convertPgTextValue(1700, '12345678901234567890.123')).toBe('12345678901234567890.123');
    expect(convertPgTextValue(3802, '{"id": 12345678901234567890}')).toBe('{"id": 12345678901234567890}');
    expect(convertPgTextValue(1184, '2026-12-15 10:00:00+00')).toBe('2026-12-15 10:00:00+00');
  });
});

describe('BUILTIN_PG_TYPES', () => {
  it('names common types the way the editor shows them', () => {
    expect(BUILTIN_PG_TYPES[23]).toBe('int4');
    expect(BUILTIN_PG_TYPES[1184]).toBe('timestamptz');
    expect(BUILTIN_PG_TYPES[3802]).toBe('jsonb');
    expect(BUILTIN_PG_TYPES[1007]).toBe('int4[]');
  });
});
