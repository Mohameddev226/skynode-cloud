import { MethodNotAllowedException } from '@nestjs/common';
import { getIntrospectionQuery } from 'graphql';
import { GraphqlGatewayService } from './graphql.service';
import {
  GRAPHQL_LIMITS,
  GRAPHQL_LIMIT_CODES,
  checkDocumentLimits,
  parseGraphqlSource,
} from './graphql-limits';
import { RealtimeService } from '../realtime/realtime.service';
import { ProjectConnectionManager } from '../database-studio/project-connection.manager';
import type { ResolvedApiContext } from './guards/tenant-api.guard';

const PROJECT_REF = 'p12345678901';
const TENANT_ID = '11111111-1111-1111-1111-111111111111';

const ctx: ResolvedApiContext = {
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

/** stations 1-n orders (orders.station_id -> stations.id), as in phase6-gateway.spec.ts. */
function createService() {
  const dataQueries: string[] = [];
  const client = {
    query: jest.fn(async (sql: string, params: any[] = []) => {
      if (sql.includes('FROM information_schema.columns')) {
        return {
          rows: [
            { table_name: 'stations', column_name: 'id', data_type: 'uuid', udt_name: 'uuid', is_nullable: 'NO' },
            { table_name: 'stations', column_name: 'name', data_type: 'text', udt_name: 'text', is_nullable: 'NO' },
            { table_name: 'orders', column_name: 'id', data_type: 'uuid', udt_name: 'uuid', is_nullable: 'NO' },
            { table_name: 'orders', column_name: 'station_id', data_type: 'uuid', udt_name: 'uuid', is_nullable: 'NO' },
            { table_name: 'orders', column_name: 'liters', data_type: 'integer', udt_name: 'int4', is_nullable: 'NO' },
          ],
        };
      }
      if (sql.includes("con.contype = 'p'")) {
        return { rows: [{ table_name: 'stations', column_name: 'id' }, { table_name: 'orders', column_name: 'id' }] };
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
      dataQueries.push(sql);
      if (sql.includes('SELECT * FROM "public"."orders"')) {
        return { rows: [{ id: 'ord-1', station_id: 'st-1', liters: 250 }] };
      }
      if (sql.includes('SELECT * FROM "public"."stations"')) {
        return { rows: [{ id: params[0] ?? 'st-1', name: 'Airport Station' }] };
      }
      if (sql.includes('INSERT INTO')) {
        return { rows: [{ id: 'ord-2', station_id: 'st-1', liters: 500 }] };
      }
      return { rows: [] };
    }),
  };
  const withTenantTransaction = jest.fn((_c: any, _r: any, _ctx: any, fn: any) => fn(client));
  const connManager = { withTenantTransaction } as unknown as ProjectConnectionManager;
  const realtime = { broadcast: jest.fn() } as unknown as RealtimeService;
  return { service: new GraphqlGatewayService(connManager, realtime), withTenantTransaction, dataQueries };
}

const codeOf = (result: { errors?: readonly any[] }) => result.errors?.[0]?.extensions?.code;

function nested(depth: number): string {
  // orders { station { orders { station { ... id } } } } with `depth` levels of fields in total
  let body = 'id';
  for (let level = depth - 1; level >= 1; level--) {
    const field = level === 1 ? 'orders' : level % 2 === 0 ? 'station' : 'orders(limit: 1)';
    body = `${field} { ${body} }`;
  }
  return `{ ${body} }`;
}

describe('GraphQL request limits', () => {
  describe('rejected before any database work', () => {
    it('refuses a query longer than the character limit', async () => {
      const { service, withTenantTransaction } = createService();
      const query = `{ _health }${' '.repeat(GRAPHQL_LIMITS.maxQueryLength)}`;
      const res = await service.executeGraphQL(ctx, { query });
      expect(codeOf(res)).toBe(GRAPHQL_LIMIT_CODES.tooLarge);
      expect(withTenantTransaction).not.toHaveBeenCalled();
    });

    it('refuses a query with too many tokens', async () => {
      const { service, withTenantTransaction } = createService();
      const query = `{ ${Array.from({ length: 3000 }, (_, i) => `a${i}: _health`).join(' ')} }`;
      expect(query.length).toBeLessThan(GRAPHQL_LIMITS.maxQueryLength * 3);
      const res = parseGraphqlSource(query, { ...GRAPHQL_LIMITS, maxQueryLength: 1_000_000 });
      expect('errors' in res && res.errors[0]!.extensions.code).toBe(GRAPHQL_LIMIT_CODES.tooLarge);
      const viaService = await service.executeGraphQL(ctx, { query });
      expect(viaService.errors).toHaveLength(1);
      expect(withTenantTransaction).not.toHaveBeenCalled();
    });

    it('returns syntax errors as GraphQL errors without opening a transaction', async () => {
      const { service, withTenantTransaction } = createService();
      const res = await service.executeGraphQL(ctx, { query: '{ orders { id }' });
      expect(res.errors?.[0]?.message).toMatch(/Syntax Error/);
      expect(withTenantTransaction).not.toHaveBeenCalled();
    });

    it(`accepts depth ${GRAPHQL_LIMITS.maxDepth} and refuses depth ${GRAPHQL_LIMITS.maxDepth + 1}`, async () => {
      expect(checkDocumentLimits(parseOk(nested(GRAPHQL_LIMITS.maxDepth)))).toBeNull();

      const { service, withTenantTransaction } = createService();
      const res = await service.executeGraphQL(ctx, { query: nested(GRAPHQL_LIMITS.maxDepth + 1) });
      expect(codeOf(res)).toBe(GRAPHQL_LIMIT_CODES.tooDeep);
      expect(withTenantTransaction).not.toHaveBeenCalled();
    });

    it('counts depth through fragments and inline fragments', async () => {
      const { service, withTenantTransaction } = createService();
      const query = `
        query { ...Root }
        fragment Root on Query { orders { ... on Orders { station { ...S } } } }
        fragment S on Stations { orders { station { orders { station { orders { station { orders { station { id } } } } } } } } }
      `;
      const res = await service.executeGraphQL(ctx, { query });
      expect(codeOf(res)).toBe(GRAPHQL_LIMIT_CODES.tooDeep);
      expect(withTenantTransaction).not.toHaveBeenCalled();
    });

    it('refuses too many field selections (aliases count)', async () => {
      const { service, withTenantTransaction } = createService();
      const aliases = Array.from({ length: GRAPHQL_LIMITS.maxFields + 1 }, (_, i) => `h${i}: _health`);
      const res = await service.executeGraphQL(ctx, { query: `{ ${aliases.join(' ')} }` });
      expect(codeOf(res)).toBe(GRAPHQL_LIMIT_CODES.tooComplex);
      expect(withTenantTransaction).not.toHaveBeenCalled();
    });

    it('stops exponential fragment expansion quickly', async () => {
      const { service, withTenantTransaction } = createService();
      const frags = Array.from({ length: 30 }, (_, i) =>
        i === 29 ? `fragment F${i} on Query { _health }` : `fragment F${i} on Query { ...F${i + 1} ...F${i + 1} }`,
      );
      const started = Date.now();
      const res = await service.executeGraphQL(ctx, { query: `{ ...F0 } ${frags.join(' ')}` });
      expect(Date.now() - started).toBeLessThan(2000);
      expect(codeOf(res)).toBe(GRAPHQL_LIMIT_CODES.tooComplex);
      expect(withTenantTransaction).not.toHaveBeenCalled();
    });

    it('refuses deeply nested introspection lists', async () => {
      const { service, withTenantTransaction } = createService();
      const query = '{ __type(name: "Orders") { fields { type { fields { type { fields { name } } } } } } }';
      const res = await service.executeGraphQL(ctx, { query });
      expect(codeOf(res)).toBe(GRAPHQL_LIMIT_CODES.tooComplex);
      expect(withTenantTransaction).not.toHaveBeenCalled();
    });

    it('refuses more than the allowed number of introspection selections', async () => {
      const { service, withTenantTransaction } = createService();
      const roots = Array.from({ length: GRAPHQL_LIMITS.maxIntrospectionRoots + 1 }, (_, i) => `s${i}: __schema { queryType { name } }`);
      const res = await service.executeGraphQL(ctx, { query: `{ ${roots.join(' ')} }` });
      expect(codeOf(res)).toBe(GRAPHQL_LIMIT_CODES.tooComplex);
      expect(withTenantTransaction).not.toHaveBeenCalled();
    });

    it('refuses mutations sent with GET (405) and still runs GET queries', async () => {
      const { service, withTenantTransaction, dataQueries } = createService();
      await expect(
        service.executeGraphQL(
          ctx,
          { query: 'mutation { insert_orders(input: { liters: 1 }) { id } }' },
          { allowMutations: false },
        ),
      ).rejects.toBeInstanceOf(MethodNotAllowedException);
      expect(withTenantTransaction).not.toHaveBeenCalled();

      const ok = await service.executeGraphQL(ctx, { query: '{ orders { id } }' }, { allowMutations: false });
      expect(ok.errors).toBeUndefined();
      expect(dataQueries).toHaveLength(1);
    });
  });

  describe('estimated database cost (after validation, before execution)', () => {
    it('allows a normal nested query and runs it', async () => {
      const { service, dataQueries } = createService();
      const res = await service.executeGraphQL(ctx, { query: '{ orders(limit: 1000) { id station { name } } }' });
      expect(res.errors).toBeUndefined();
      expect((res.data as any).orders[0].station.name).toBe('Airport Station');
      expect(dataQueries.length).toBeGreaterThan(0);
    });

    it('refuses nested lists whose sizes multiply, without running any data query', async () => {
      const { service, dataQueries } = createService();
      const res = await service.executeGraphQL(ctx, {
        query: '{ stations(limit: 100) { orders(limit: 30) { station { name } } } }', // 1 + 100 + 3000 queries
      });
      expect(codeOf(res)).toBe(GRAPHQL_LIMIT_CODES.tooComplex);
      expect(res.errors?.[0]?.message).toMatch(/database queries/);
      expect(dataQueries).toHaveLength(0);
    });

    it('refuses aliased root lists that read too many rows', async () => {
      const { service, dataQueries } = createService();
      const aliases = Array.from({ length: 51 }, (_, i) => `o${i}: orders(limit: 1000) { id }`);
      const res = await service.executeGraphQL(ctx, { query: `{ ${aliases.join(' ')} }` });
      expect(codeOf(res)).toBe(GRAPHQL_LIMIT_CODES.tooComplex);
      expect(res.errors?.[0]?.message).toMatch(/rows/);
      expect(dataQueries).toHaveLength(0);
    });

    it('uses variable values and variable defaults for limit arguments', async () => {
      const query = 'query Q($l: Int = 500) { stations(limit: $l) { orders(limit: $l) { station { name } } } }';

      const big = createService();
      const refused = await big.service.executeGraphQL(ctx, { query });
      expect(codeOf(refused)).toBe(GRAPHQL_LIMIT_CODES.tooComplex);
      expect(big.dataQueries).toHaveLength(0);

      const small = createService();
      const allowed = await small.service.executeGraphQL(ctx, { query, variables: { l: 5 } });
      expect(allowed.errors).toBeUndefined();
    });

    it('caps limit values the same way the resolvers do', async () => {
      const { service } = createService();
      // limit 1000000 on a nested list is executed as 500: 1 + 40 + 40*500 = 20041 queries > 2000
      const res = await service.executeGraphQL(ctx, {
        query: '{ stations(limit: 40) { orders(limit: 1000000) { station { id } } } }',
      });
      expect(codeOf(res)).toBe(GRAPHQL_LIMIT_CODES.tooComplex);
      // negative and zero limits are executed as 1
      const tiny = await service.executeGraphQL(ctx, {
        query: '{ stations(limit: -5) { orders(limit: 0) { station { id } } } }',
      });
      expect(tiny.errors).toBeUndefined();
    });

    it('reports unknown fields and fragment cycles through standard validation', async () => {
      const { service, dataQueries } = createService();
      const unknown = await service.executeGraphQL(ctx, { query: '{ nope { id } }' });
      expect(unknown.errors?.[0]?.message).toMatch(/Cannot query field "nope"/);

      const cycle = await service.executeGraphQL(ctx, {
        query: '{ ...A } fragment A on Query { ...B } fragment B on Query { ...A }',
      });
      expect(cycle.errors?.some((e) => /Cannot spread fragment "A" within itself/.test(e.message))).toBe(true);
      expect(dataQueries).toHaveLength(0);
    });

    it('does not run any mutation of a refused operation', async () => {
      const { service, dataQueries } = createService();
      const res = await service.executeGraphQL(ctx, {
        query: 'mutation { insert_orders(input: { liters: 1 }) { station { orders(limit: 500) { station { orders(limit: 500) { id } } } } } }',
      });
      expect(codeOf(res)).toBe(GRAPHQL_LIMIT_CODES.tooComplex);
      expect(dataQueries).toHaveLength(0);
    });
  });

  describe('standard tooling keeps working', () => {
    it('runs the standard introspection query (GraphiQL / codegen)', async () => {
      const { service } = createService();
      const res = await service.executeGraphQL(ctx, { query: getIntrospectionQuery() });
      expect(res.errors).toBeUndefined();
      const names = (res.data as any).__schema.types.map((t: any) => t.name);
      expect(names).toEqual(expect.arrayContaining(['Orders', 'Stations', 'Query', 'Mutation']));
    });

    it('runs __typename and operationName selection as before', async () => {
      const { service } = createService();
      const res = await service.executeGraphQL(ctx, {
        query: 'query A { __typename } query B { orders { id } }',
        operationName: 'B',
      });
      expect(res.errors).toBeUndefined();
      expect((res.data as any).orders).toHaveLength(1);
    });
  });
});

function parseOk(query: string) {
  const res = parseGraphqlSource(query);
  if ('errors' in res) throw res.errors[0];
  return res.document;
}
