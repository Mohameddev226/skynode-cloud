/**
 * Built-in PostgreSQL type OIDs (stable across versions, from pg_type.dat) mapped to the
 * short names the SQL editor shows in result headers. Array types use the `elem[]` form.
 * Unknown OIDs (enums, domains, composites, extension types) are resolved at runtime
 * with pg_catalog.format_type.
 */
export const BUILTIN_PG_TYPES: Readonly<Record<number, string>> = Object.freeze({
  16: 'bool',
  17: 'bytea',
  18: 'char',
  19: 'name',
  20: 'int8',
  21: 'int2',
  22: 'int2vector',
  23: 'int4',
  24: 'regproc',
  25: 'text',
  26: 'oid',
  27: 'tid',
  28: 'xid',
  29: 'cid',
  30: 'oidvector',
  114: 'json',
  142: 'xml',
  194: 'pg_node_tree',
  199: 'json[]',
  600: 'point',
  601: 'lseg',
  602: 'path',
  603: 'box',
  604: 'polygon',
  628: 'line',
  650: 'cidr',
  651: 'cidr[]',
  700: 'float4',
  701: 'float8',
  705: 'unknown',
  718: 'circle',
  774: 'macaddr8',
  790: 'money',
  829: 'macaddr',
  869: 'inet',
  1000: 'bool[]',
  1001: 'bytea[]',
  1002: 'char[]',
  1003: 'name[]',
  1005: 'int2[]',
  1007: 'int4[]',
  1009: 'text[]',
  1014: 'bpchar[]',
  1015: 'varchar[]',
  1016: 'int8[]',
  1021: 'float4[]',
  1022: 'float8[]',
  1028: 'oid[]',
  1033: 'aclitem',
  1034: 'aclitem[]',
  1041: 'inet[]',
  1042: 'bpchar',
  1043: 'varchar',
  1082: 'date',
  1083: 'time',
  1114: 'timestamp',
  1115: 'timestamp[]',
  1182: 'date[]',
  1183: 'time[]',
  1184: 'timestamptz',
  1185: 'timestamptz[]',
  1186: 'interval',
  1187: 'interval[]',
  1231: 'numeric[]',
  1266: 'timetz',
  1560: 'bit',
  1562: 'varbit',
  1700: 'numeric',
  2205: 'regclass',
  2206: 'regtype',
  2249: 'record',
  2275: 'cstring',
  2278: 'void',
  2950: 'uuid',
  2951: 'uuid[]',
  3220: 'pg_lsn',
  3614: 'tsvector',
  3615: 'tsquery',
  3802: 'jsonb',
  3807: 'jsonb[]',
  3904: 'int4range',
  3906: 'numrange',
  3908: 'tsrange',
  3910: 'tstzrange',
  3912: 'daterange',
  3926: 'int8range',
  4072: 'jsonpath',
  4089: 'regnamespace',
  4096: 'regrole',
  4451: 'int4multirange',
  4532: 'nummultirange',
  4533: 'tsmultirange',
  4534: 'tstzmultirange',
  4535: 'datemultirange',
  4536: 'int8multirange',
});

const BOOL = 16;
const SAFE_NUMBER_TYPES = new Set([21, 23, 26, 700, 701]); // int2, int4, oid, float4, float8

/**
 * Converts a text-format value to JSON. Only conversions that cannot lose information are
 * applied: booleans, and int2/int4/oid/float4/float8 when finite. Everything else
 * (int8, numeric, json, timestamps, ...) stays as the exact text PostgreSQL returned.
 */
export function convertPgTextValue(dataTypeId: number, value: string | null): string | number | boolean | null {
  if (value === null) return null;
  if (dataTypeId === BOOL) {
    if (value === 't') return true;
    if (value === 'f') return false;
    return value;
  }
  if (SAFE_NUMBER_TYPES.has(dataTypeId)) {
    const num = Number(value);
    // NaN/Infinity and -0 have no exact JSON number form, so keep their text.
    return Number.isFinite(num) && value.trim() !== '' && !Object.is(num, -0) ? num : value;
  }
  return value;
}
