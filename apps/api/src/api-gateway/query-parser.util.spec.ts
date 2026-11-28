import { BadRequestException } from '@nestjs/common';
import {
  buildJsonObjectSql,
  ForeignKeyEdge,
  parseSelectClause,
  resolveForeignKeyEdge,
  splitTopLevelComma,
} from './utils/query-parser.util';

describe('PostgREST Query Parser & FK Join Builder', () => {
  const sampleEdges: ForeignKeyEdge[] = [
    {
      constraint_name: 'fk_orders_station',
      src_schema: 'public',
      src_table: 'orders',
      src_col: 'station_id',
      ref_schema: 'public',
      ref_table: 'stations',
      ref_col: 'id',
    },
    {
      constraint_name: 'fk_orders_alt_station',
      src_schema: 'public',
      src_table: 'orders',
      src_col: 'backup_station_id',
      ref_schema: 'public',
      ref_table: 'stations',
      ref_col: 'id',
    },
    {
      constraint_name: 'fk_stations_region',
      src_schema: 'public',
      src_table: 'stations',
      src_col: 'region_id',
      ref_schema: 'public',
      ref_table: 'regions',
      ref_col: 'id',
    },
  ];

  it('splits top-level commas while preserving nested parentheses', () => {
    expect(splitTopLevelComma('id,name,station:stations(id,name,regions(name))')).toEqual([
      'id',
      'name',
      'station:stations(id,name,regions(name))',
    ]);
    expect(() => splitTopLevelComma('id,stations(name')).toThrow(BadRequestException);
  });

  it('parses simple select clauses, FK hints, aliases, and depth-2 nesting', () => {
    expect(parseSelectClause()).toEqual({ baseColumns: ['*'], relations: [] });

    const parsed = parseSelectClause('id,total,station:stations!backup_station_id(id,name,regions(name))');
    expect(parsed.baseColumns).toEqual(['id', 'total']);
    expect(parsed.relations).toHaveLength(1);
    expect(parsed.relations[0]).toEqual({
      alias: 'station',
      targetTable: 'stations',
      fkHint: 'backup_station_id',
      columns: ['id', 'name'],
      relations: [
        {
          alias: 'regions',
          targetTable: 'regions',
          fkHint: null,
          columns: ['name'],
          relations: [],
        },
      ],
    });
  });

  it('enforces maximum embedding depth and rejects unsafe SQL identifiers', () => {
    expect(() => parseSelectClause('a(b(c(d)))')).toThrow(BadRequestException);
    expect(() => parseSelectClause('id,bad col')).toThrow(BadRequestException);
    expect(() => parseSelectClause('stations("drop;--")')).toThrow(BadRequestException);
  });

  it('resolves many-to-one forward and one-to-many reverse FKs accurately', () => {
    const m2o = resolveForeignKeyEdge(sampleEdges, 'public', 'orders', 'stations', 'backup_station_id');
    expect(m2o).toEqual({
      direction: 'many_to_one',
      targetSchema: 'public',
      targetTable: 'stations',
      fromColumn: 'backup_station_id',
      targetColumn: 'id',
    });

    const o2m = resolveForeignKeyEdge(sampleEdges, 'public', 'stations', 'orders', null);
    expect(o2m).toEqual({
      direction: 'one_to_many',
      targetSchema: 'public',
      targetTable: 'orders',
      fromColumn: 'id',
      targetColumn: 'station_id',
    });

    expect(() => resolveForeignKeyEdge(sampleEdges, 'public', 'orders', 'nonexistent', null)).toThrow(
      BadRequestException,
    );
  });

  it('builds safe jsonb projection SQL for * and explicit columns', () => {
    expect(buildJsonObjectSql('_rel_0', ['id', 'name'], [])).toBe(
      `jsonb_build_object('id', "_rel_0"."id", 'name', "_rel_0"."name")`,
    );
    expect(
      buildJsonObjectSql('_rel_0', ['*'], [{ alias: 'region', sql: '(SELECT ...)' }]),
    ).toBe(`(to_jsonb("_rel_0") || jsonb_build_object('region', (SELECT ...)))`);
  });
});
