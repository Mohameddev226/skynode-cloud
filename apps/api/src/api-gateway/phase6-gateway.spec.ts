import { ForbiddenException } from '@nestjs/common';
import { ApiGatewayService } from './api-gateway.service';
import { GraphqlGatewayService } from './graphql.service';
import { RealtimeService } from '../realtime/realtime.service';
import { ProjectConnectionManager } from '../database-studio/project-connection.manager';
import type { ResolvedApiContext } from './guards/tenant-api.guard';

describe('Phase 6 API Gateway Extensions (FK Joins, Full-Text Search, Auto-GraphQL)', () => {
  const PROJECT_REF = 'p12345678901';
  const TENANT_ID = '11111111-1111-1111-1111-111111111111';

  const baseCtx: ResolvedApiContext = {
    projectId: 'proj-1',
    projectRef: PROJECT_REF,
    creds: {
      host: 'localhost',
      port: 5432,
      database: `skynode_proj_${PROJECT_REF}`,
      user: `proj_${PROJECT_REF}_admin`,
      password: 'secret',
    },
    apiRole: 'authenticated',
    userId: 'user-1',
    tenantId: TENANT_ID,
    tenantRole: 'owner',
  };

  describe('REST FK Joins & Full-Text Search', () => {
    it('generates FK join subqueries and table-wide FTS/ILIKE filters', async () => {
      const queries: Array<{ sql: string; params: any[] }> = [];
      const mockClient = {
        query: jest.fn(async (sql: string, params: any[] = []) => {
          queries.push({ sql, params });
          if (sql.includes('FROM pg_constraint con')) {
            return {
              rows: [
                {
                  constraint_name: 'fk_orders_station',
                  src_schema: 'public',
                  src_table: 'orders',
                  src_col: 'station_id',
                  ref_schema: 'public',
                  ref_table: 'stations',
                  ref_col: 'id',
                },
              ],
            };
          }
          if (sql.includes('information_schema.columns')) {
            return { rows: [{ column_name: 'title' }, { column_name: 'notes' }] };
          }
          if (sql.includes('count(*)::int AS total')) {
            return { rows: [{ total: 1 }] };
          }
          if (sql.includes('SELECT "_base"')) {
            return {
              rows: [
                {
                  id: 'ord-1',
                  title: 'Diesel delivery',
                  station: { id: 'st-1', name: 'Mogadishu Central' },
                },
              ],
            };
          }
          return { rows: [] };
        }),
      };

      const connManager = {
        withTenantTransaction: jest.fn((_c: any, _r: any, _ctx: any, fn: any) => fn(mockClient)),
      } as unknown as ProjectConnectionManager;

      const apiGateway = new ApiGatewayService(connManager, new RealtimeService());

      const res = await apiGateway.getRows(baseCtx, 'public', 'orders', {
        select: 'id,title,station:stations(id,name)',
        search: 'diesel',
        notes: 'phfts.express delivery',
      });

      expect(res.total).toBe(1);
      expect(res.data[0].station.name).toBe('Mogadishu Central');

      const mainSqlCall = queries.find((q) => q.sql.includes('SELECT "_base"."id"'));
      expect(mainSqlCall).toBeDefined();
      expect(mainSqlCall!.sql).toContain('jsonb_build_object(\'id\', "_rel_0"."id", \'name\', "_rel_0"."name")');
      expect(mainSqlCall!.sql).toContain('phraseto_tsquery(\'english\'');
      expect(mainSqlCall!.sql).toContain('websearch_to_tsquery(\'english\'');
      expect(mainSqlCall!.sql).toContain('ILIKE');
      expect(mainSqlCall!.params).toContain('express delivery');
      expect(mainSqlCall!.params).toContain('diesel');
    });

    it('supports FK joins on single-row getRowById lookups', async () => {
      const mockClient = {
        query: jest.fn(async (sql: string) => {
          if (sql.includes('FROM pg_constraint con')) {
            return {
              rows: [
                {
                  constraint_name: 'fk_orders_station',
                  src_schema: 'public',
                  src_table: 'orders',
                  src_col: 'station_id',
                  ref_schema: 'public',
                  ref_table: 'stations',
                  ref_col: 'id',
                },
              ],
            };
          }
          return {
            rows: [{ id: 'ord-1', stations: { id: 'st-1', name: 'Main Depot' } }],
          };
        }),
      };

      const connManager = {
        withTenantTransaction: jest.fn((_c: any, _r: any, _ctx: any, fn: any) => fn(mockClient)),
      } as unknown as ProjectConnectionManager;

      const apiGateway = new ApiGatewayService(connManager, new RealtimeService());
      const row = await apiGateway.getRowById(
        baseCtx,
        'public',
        'orders',
        'ord-1',
        'id',
        'id,stations(id,name)',
      );

      expect(row.stations.name).toBe('Main Depot');
    });
  });

  describe('Auto-Generated GraphQL Endpoint', () => {
    function createMockGraphqlDeps() {
      const broadcastSpy = jest.fn();
      const mockRealtime = { broadcast: broadcastSpy } as unknown as RealtimeService;

      const mockClient = {
        query: jest.fn(async (sql: string, params: any[] = []) => {
          if (sql.includes('FROM information_schema.columns')) {
            return {
              rows: [
                { table_name: 'stations', column_name: 'id', data_type: 'uuid', udt_name: 'uuid', is_nullable: 'NO' },
                { table_name: 'stations', column_name: 'name', data_type: 'text', udt_name: 'text', is_nullable: 'NO' },
                { table_name: 'orders', column_name: 'id', data_type: 'uuid', udt_name: 'uuid', is_nullable: 'NO' },
                { table_name: 'orders', column_name: 'station_id', data_type: 'uuid', udt_name: 'uuid', is_nullable: 'NO' },
                { table_name: 'orders', column_name: 'liters', data_type: 'integer', udt_name: 'int4', is_nullable: 'NO' },
                { table_name: 'orders', column_name: 'tenant_id', data_type: 'uuid', udt_name: 'uuid', is_nullable: 'YES' },
              ],
            };
          }
          if (sql.includes("con.contype = 'p'")) {
            return {
              rows: [
                { table_name: 'stations', column_name: 'id' },
                { table_name: 'orders', column_name: 'id' },
              ],
            };
          }
          if (sql.includes("con.contype = 'f'")) {
            return {
              rows: [
                {
                  constraint_name: 'fk_orders_station',
                  src_schema: 'public',
                  src_table: 'orders',
                  src_col: 'station_id',
                  ref_schema: 'public',
                  ref_table: 'stations',
                  ref_col: 'id',
                },
              ],
            };
          }
          if (sql.includes('SELECT * FROM "public"."orders"')) {
            return { rows: [{ id: 'ord-1', station_id: 'st-1', liters: 250, tenant_id: TENANT_ID }] };
          }
          if (sql.includes('SELECT * FROM "public"."stations" WHERE "id" = $1')) {
            return { rows: [{ id: params[0], name: 'Airport Station' }] };
          }
          if (sql.includes('INSERT INTO "public"."orders"')) {
            return { rows: [{ id: 'ord-2', station_id: 'st-1', liters: 500, tenant_id: TENANT_ID }] };
          }
          return { rows: [] };
        }),
      };

      const connManager = {
        withTenantTransaction: jest.fn((_c: any, _r: any, _ctx: any, fn: any) => fn(mockClient)),
      } as unknown as ProjectConnectionManager;

      return {
        service: new GraphqlGatewayService(connManager, mockRealtime),
        broadcastSpy,
      };
    }

    it('blocks non-service-role GraphQL introspection against auth schema', async () => {
      const { service } = createMockGraphqlDeps();
      await expect(service.getSchemaSdl(baseCtx, 'auth')).rejects.toThrow(ForbiddenException);
    });

    it('introspects tables & FKs to emit SDL, execute nested FK queries, and broadcast mutations', async () => {
      const { service, broadcastSpy } = createMockGraphqlDeps();

      const sdlRes = await service.getSchemaSdl(baseCtx, 'public');
      expect(sdlRes.tableCount).toBe(2);
      expect(sdlRes.sdl).toContain('type Orders');
      expect(sdlRes.sdl).toContain('type Stations');
      expect(sdlRes.sdl).toContain('insert_orders');

      const queryRes = await service.executeGraphQL(baseCtx, {
        query: `
          query {
            orders(limit: 10, filter: { liters: { gte: 100 } }) {
              id
              liters
              station {
                id
                name
              }
            }
          }
        `,
      });
      expect(queryRes.errors).toBeUndefined();
      expect((queryRes.data as any).orders[0].station.name).toBe('Airport Station');

      const mutRes = await service.executeGraphQL(baseCtx, {
        query: `
          mutation {
            insert_orders(input: { station_id: "st-1", liters: 500 }) {
              id
              liters
            }
          }
        `,
      });
      expect(mutRes.errors).toBeUndefined();
      expect((mutRes.data as any).insert_orders.id).toBe('ord-2');
      expect(broadcastSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          project: PROJECT_REF,
          tenantId: TENANT_ID,
          table: 'orders',
          eventType: 'INSERT',
        }),
      );
    });
  });
});
