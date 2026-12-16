import {
  Injectable,
  BadRequestException,
  ForbiddenException,
  MethodNotAllowedException,
} from '@nestjs/common';
import { PoolClient } from 'pg';
import {
  GraphQLSchema,
  GraphQLObjectType,
  GraphQLInputObjectType,
  GraphQLList,
  GraphQLNonNull,
  GraphQLString,
  GraphQLInt,
  GraphQLFloat,
  GraphQLBoolean,
  GraphQLScalarType,
  GraphQLFieldConfigMap,
  GraphQLInputFieldConfigMap,
  Kind,
  ValueNode,
  ExecutionResult,
  execute,
  getOperationAST,
  printSchema,
  specifiedRules,
  validate,
  validateSchema,
} from 'graphql';
import { ProjectConnectionManager } from '../database-studio/project-connection.manager';
import { RealtimeService } from '../realtime/realtime.service';
import type { ResolvedApiContext } from './guards/tenant-api.guard';
import { assertSafeSqlIdent, ForeignKeyEdge } from './utils/query-parser.util';
import { checkDocumentLimits, checkExecutionCost, parseGraphqlSource } from './graphql-limits';

interface TableColumnMeta {
  table_name: string;
  column_name: string;
  data_type: string;
  udt_name: string;
  is_nullable: 'YES' | 'NO';
}

interface PrimaryKeyRow {
  table_name: string;
  column_name: string;
}

interface QueuedRealtimeEvent {
  table: string;
  eventType: 'INSERT' | 'UPDATE' | 'DELETE';
  record: Record<string, any>;
  oldRecord?: Record<string, any>;
}

interface GqlExecContext {
  client: PoolClient;
  schemaName: string;
  apiRole: ResolvedApiContext['apiRole'];
  realtimeEvents: QueuedRealtimeEvent[];
}

function parseJsonLiteral(ast: ValueNode): any {
  switch (ast.kind) {
    case Kind.STRING:
    case Kind.BOOLEAN:
      return ast.value;
    case Kind.INT:
    case Kind.FLOAT:
      return Number(ast.value);
    case Kind.OBJECT: {
      const obj: Record<string, any> = {};
      for (const field of ast.fields) {
        obj[field.name.value] = parseJsonLiteral(field.value);
      }
      return obj;
    }
    case Kind.LIST:
      return ast.values.map((v) => parseJsonLiteral(v));
    case Kind.NULL:
      return null;
    default:
      return null;
  }
}

export const GraphQLJSONScalar = new GraphQLScalarType({
  name: 'JSON',
  description: 'Arbitrary JSON value or filter operator object',
  serialize: (value: any) => value,
  parseValue: (value: any) => value,
  parseLiteral: (ast: ValueNode) => parseJsonLiteral(ast),
});

function toGraphQLTypeName(tableName: string): string {
  const cleaned = tableName
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('');
  return /^[A-Za-z_]/.test(cleaned) ? cleaned : `T_${cleaned}`;
}

function mapPgTypeToGraphQL(udtName: string, dataType: string) {
  const udt = udtName.toLowerCase();
  const dt = dataType.toLowerCase();
  if (udt === 'bool' || dt === 'boolean') return GraphQLBoolean;
  if (['int2', 'int4', 'serial', 'serial4'].includes(udt) || dt === 'integer' || dt === 'smallint') {
    return GraphQLInt;
  }
  if (['float4', 'float8', 'numeric', 'decimal'].includes(udt) || dt === 'numeric' || dt === 'double precision' || dt === 'real') {
    return GraphQLFloat;
  }
  if (udt === 'json' || udt === 'jsonb' || dt === 'json' || dt === 'jsonb' || udt.startsWith('_')) {
    return GraphQLJSONScalar;
  }
  return GraphQLString;
}

@Injectable()
export class GraphqlGatewayService {
  constructor(
    private readonly connectionManager: ProjectConnectionManager,
    private readonly realtimeService: RealtimeService,
  ) {}

  private validateSchemaAccess(schema: string, apiRole: ResolvedApiContext['apiRole']): string {
    const safeSchema = assertSafeSqlIdent(schema);
    const blockedAlways = new Set(['pg_catalog', 'information_schema', 'pg_toast']);
    if (blockedAlways.has(safeSchema.toLowerCase())) {
      throw new ForbiddenException(`Access to system schema "${safeSchema}" is denied`);
    }
    const restricted = new Set(['auth', 'storage']);
    if (restricted.has(safeSchema.toLowerCase()) && apiRole !== 'service_role') {
      throw new ForbiddenException(
        `Direct GraphQL access to internal schema "${safeSchema}" requires service_role privileges`,
      );
    }
    return safeSchema;
  }

  private buildFilterClauses(
    filter: Record<string, any> | undefined,
    tableColumns: Set<string>,
    values: any[],
    search?: string,
    textColumns: string[] = [],
  ): string {
    const clauses: string[] = [];

    if (filter && typeof filter === 'object') {
      for (const [rawCol, cond] of Object.entries(filter)) {
        if (!tableColumns.has(rawCol)) {
          throw new BadRequestException(`Unknown filter column: ${rawCol}`);
        }
        const safeCol = `"${assertSafeSqlIdent(rawCol)}"`;

        if (cond === null) {
          clauses.push(`${safeCol} IS NULL`);
          continue;
        }

        if (typeof cond === 'object' && !Array.isArray(cond)) {
          for (const [op, opVal] of Object.entries(cond)) {
            if (op === 'eq') {
              values.push(opVal);
              clauses.push(`${safeCol} = $${values.length}`);
            } else if (op === 'neq') {
              values.push(opVal);
              clauses.push(`${safeCol} != $${values.length}`);
            } else if (op === 'gt') {
              values.push(opVal);
              clauses.push(`${safeCol} > $${values.length}`);
            } else if (op === 'gte') {
              values.push(opVal);
              clauses.push(`${safeCol} >= $${values.length}`);
            } else if (op === 'lt') {
              values.push(opVal);
              clauses.push(`${safeCol} < $${values.length}`);
            } else if (op === 'lte') {
              values.push(opVal);
              clauses.push(`${safeCol} <= $${values.length}`);
            } else if (op === 'ilike') {
              values.push(String(opVal));
              clauses.push(`${safeCol} ILIKE $${values.length}`);
            } else if (op === 'like') {
              values.push(String(opVal));
              clauses.push(`${safeCol} LIKE $${values.length}`);
            } else if (op === 'in' && Array.isArray(opVal) && opVal.length > 0) {
              const ph = opVal.map((item) => {
                values.push(item);
                return `$${values.length}`;
              });
              clauses.push(`${safeCol} IN (${ph.join(', ')})`);
            } else if (op === 'isNull') {
              clauses.push(opVal ? `${safeCol} IS NULL` : `${safeCol} IS NOT NULL`);
            } else if (op === 'fts') {
              values.push(String(opVal));
              clauses.push(
                `to_tsvector('english', COALESCE(${safeCol}::text, '')) @@ websearch_to_tsquery('english', $${values.length})`,
              );
            }
          }
          continue;
        }

        values.push(cond);
        clauses.push(`${safeCol} = $${values.length}`);
      }
    }

    if (search && search.trim()) {
      const term = search.trim();
      if (textColumns.length === 0) {
        clauses.push('FALSE');
      } else {
        const docExpr =
          textColumns.length === 1
            ? `COALESCE("${textColumns[0]}"::text, '')`
            : `concat_ws(' ', ${textColumns.map((c) => `COALESCE("${c}"::text, '')`).join(', ')})`;
        values.push(term);
        const tsPh = `$${values.length}`;
        const escaped = term.replace(/[%_\\]/g, '\\$&');
        values.push(`%${escaped}%`);
        const likePh = `$${values.length}`;
        clauses.push(
          `(to_tsvector('english', ${docExpr}) @@ websearch_to_tsquery('english', ${tsPh}) OR ${docExpr} ILIKE ${likePh} ESCAPE '\\')`,
        );
      }
    }

    return clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  }

  private async introspectAndBuildSchema(
    client: PoolClient,
    schemaName: string,
    apiRole: ResolvedApiContext['apiRole'],
  ): Promise<{ schema: GraphQLSchema; tableCount: number }> {
    const colRes = await client.query<TableColumnMeta>(
      `SELECT c.table_name, c.column_name, c.data_type, c.udt_name, c.is_nullable
       FROM information_schema.columns c
       JOIN information_schema.tables t
         ON t.table_schema = c.table_schema AND t.table_name = c.table_name
       WHERE c.table_schema = $1
         AND t.table_type = 'BASE TABLE'
       ORDER BY c.table_name, c.ordinal_position`,
      [schemaName],
    );

    const pkRes = await client.query<PrimaryKeyRow>(
      `SELECT tbl.relname AS table_name, att.attname AS column_name
       FROM pg_constraint con
       JOIN pg_class tbl ON tbl.oid = con.conrelid
       JOIN pg_namespace ns ON ns.oid = tbl.relnamespace
       JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = con.conkey[1]
       WHERE con.contype = 'p' AND ns.nspname = $1`,
      [schemaName],
    );

    const fkRes = await client.query<ForeignKeyEdge>(
      `SELECT
         con.conname AS constraint_name,
         src_ns.nspname AS src_schema,
         src_tbl.relname AS src_table,
         src_att.attname AS src_col,
         ref_ns.nspname AS ref_schema,
         ref_tbl.relname AS ref_table,
         ref_att.attname AS ref_col
       FROM pg_constraint con
       JOIN pg_class src_tbl ON src_tbl.oid = con.conrelid
       JOIN pg_namespace src_ns ON src_ns.oid = src_tbl.relnamespace
       JOIN pg_attribute src_att ON src_att.attrelid = con.conrelid AND src_att.attnum = con.conkey[1]
       JOIN pg_class ref_tbl ON ref_tbl.oid = con.confrelid
       JOIN pg_namespace ref_ns ON ref_ns.oid = ref_tbl.relnamespace
       JOIN pg_attribute ref_att ON ref_att.attrelid = con.confrelid AND ref_att.attnum = con.confkey[1]
       WHERE con.contype = 'f'
         AND src_ns.nspname = $1
         AND ref_ns.nspname = $1`,
      [schemaName],
    );

    const tableCols = new Map<string, TableColumnMeta[]>();
    for (const row of colRes.rows) {
      if (!/^[a-zA-Z0-9_]+$/.test(row.table_name) || !/^[a-zA-Z0-9_]+$/.test(row.column_name)) {
        continue;
      }
      const list = tableCols.get(row.table_name) ?? [];
      list.push(row);
      tableCols.set(row.table_name, list);
    }

    const pkMap = new Map<string, string>();
    for (const pk of pkRes.rows) {
      if (!pkMap.has(pk.table_name)) {
        pkMap.set(pk.table_name, pk.column_name);
      }
    }

    const objectTypes = new Map<string, GraphQLObjectType>();
    const inputTypes = new Map<string, GraphQLInputObjectType>();
    const filterInputTypes = new Map<string, GraphQLInputObjectType>();
    const usedTypeNames = new Set<string>();

    const makeUniqueTypeName = (base: string, suffix = ''): string => {
      let candidate = `${base}${suffix}`;
      let i = 2;
      while (usedTypeNames.has(candidate)) {
        candidate = `${base}_${i++}${suffix}`;
      }
      usedTypeNames.add(candidate);
      return candidate;
    };

    for (const [tableName, cols] of tableCols.entries()) {
      const baseTypeName = makeUniqueTypeName(toGraphQLTypeName(tableName));
      const inputTypeName = makeUniqueTypeName(baseTypeName, 'Input');
      const filterTypeName = makeUniqueTypeName(baseTypeName, 'FilterInput');

      const objType = new GraphQLObjectType({
        name: baseTypeName,
        fields: () => {
          const fields: GraphQLFieldConfigMap<any, GqlExecContext> = {};
          for (const col of cols) {
            fields[col.column_name] = {
              type: mapPgTypeToGraphQL(col.udt_name, col.data_type),
            };
          }

          // Forward FK fields (many-to-one)
          for (const fk of fkRes.rows) {
            if (fk.src_table !== tableName) continue;
            const targetType = objectTypes.get(fk.ref_table);
            if (!targetType) continue;

            const baseFieldName = fk.src_col.endsWith('_id')
              ? fk.src_col.slice(0, -3)
              : fk.ref_table;
            const fieldName = fields[baseFieldName] ? `${fk.ref_table}_by_${fk.src_col}` : baseFieldName;
            if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(fieldName)) continue;

            fields[fieldName] = {
              type: targetType,
              resolve: async (parent, _args, ctx) => {
                const fkVal = parent?.[fk.src_col];
                if (fkVal === null || fkVal === undefined) return null;
                this.validateSchemaAccess(fk.ref_schema, ctx.apiRole);
                const res = await ctx.client.query(
                  `SELECT * FROM "${assertSafeSqlIdent(fk.ref_schema)}"."${assertSafeSqlIdent(fk.ref_table)}" WHERE "${assertSafeSqlIdent(fk.ref_col)}" = $1 LIMIT 1`,
                  [fkVal],
                );
                return res.rows[0] ?? null;
              },
            };
          }

          // Reverse FK fields (one-to-many)
          for (const fk of fkRes.rows) {
            if (fk.ref_table !== tableName) continue;
            const srcType = objectTypes.get(fk.src_table);
            if (!srcType) continue;

            const fieldName = fields[fk.src_table] ? `${fk.src_table}_list` : fk.src_table;
            if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(fieldName)) continue;

            fields[fieldName] = {
              type: new GraphQLList(srcType),
              args: {
                limit: { type: GraphQLInt },
                offset: { type: GraphQLInt },
              },
              resolve: async (parent, args, ctx) => {
                const pkVal = parent?.[fk.ref_col];
                if (pkVal === null || pkVal === undefined) return [];
                this.validateSchemaAccess(fk.src_schema, ctx.apiRole);
                const lim = Math.min(Math.max(Number(args.limit ?? 50), 1), 500);
                const off = Math.max(Number(args.offset ?? 0), 0);
                const res = await ctx.client.query(
                  `SELECT * FROM "${assertSafeSqlIdent(fk.src_schema)}"."${assertSafeSqlIdent(fk.src_table)}" WHERE "${assertSafeSqlIdent(fk.src_col)}" = $1 LIMIT ${lim} OFFSET ${off}`,
                  [pkVal],
                );
                return res.rows;
              },
            };
          }

          return fields;
        },
      });

      const inputFields: GraphQLInputFieldConfigMap = {};
      const filterFields: GraphQLInputFieldConfigMap = {};
      for (const col of cols) {
        inputFields[col.column_name] = {
          type: mapPgTypeToGraphQL(col.udt_name, col.data_type),
        };
        filterFields[col.column_name] = {
          type: GraphQLJSONScalar,
        };
      }

      objectTypes.set(tableName, objType);
      inputTypes.set(
        tableName,
        new GraphQLInputObjectType({
          name: inputTypeName,
          fields: inputFields,
        }),
      );
      filterInputTypes.set(
        tableName,
        new GraphQLInputObjectType({
          name: filterTypeName,
          fields: filterFields,
        }),
      );
    }

    const deletePayloadType = new GraphQLObjectType({
      name: makeUniqueTypeName('DeleteMutationResult'),
      fields: {
        success: { type: new GraphQLNonNull(GraphQLBoolean) },
        deletedCount: { type: new GraphQLNonNull(GraphQLInt) },
        deletedRecord: { type: GraphQLJSONScalar },
      },
    });

    const queryFields: GraphQLFieldConfigMap<any, GqlExecContext> = {
      _health: {
        type: new GraphQLNonNull(GraphQLBoolean),
        resolve: () => true,
      },
    };
    const mutationFields: GraphQLFieldConfigMap<any, GqlExecContext> = {};

    for (const [tableName, cols] of tableCols.entries()) {
      const objType = objectTypes.get(tableName)!;
      const inputType = inputTypes.get(tableName)!;
      const filterType = filterInputTypes.get(tableName)!;
      const colNames = new Set(cols.map((c) => c.column_name));
      const textCols = cols
        .filter((c) =>
          ['text', 'varchar', 'bpchar', 'citext', 'name'].includes(c.udt_name.toLowerCase()),
        )
        .map((c) => c.column_name);
      const pkCol = pkMap.get(tableName) ?? (colNames.has('id') ? 'id' : cols[0]?.column_name);

      queryFields[tableName] = {
        type: new GraphQLList(objType),
        args: {
          limit: { type: GraphQLInt },
          offset: { type: GraphQLInt },
          orderBy: { type: GraphQLString },
          search: { type: GraphQLString },
          filter: { type: filterType },
        },
        resolve: async (_root, args, ctx) => {
          const safeTable = assertSafeSqlIdent(tableName);
          const safeSchema = assertSafeSqlIdent(ctx.schemaName);
          const values: any[] = [];
          const whereSql = this.buildFilterClauses(
            args.filter,
            colNames,
            values,
            args.search,
            textCols,
          );

          let orderSql = '';
          if (typeof args.orderBy === 'string' && args.orderBy.trim()) {
            const parts = args.orderBy.trim().split('.');
            const col = parts[0]!;
            if (!colNames.has(col)) {
              throw new BadRequestException(`Unknown orderBy column: ${col}`);
            }
            const dir = parts[1]?.toLowerCase() === 'desc' ? 'DESC' : 'ASC';
            orderSql = `ORDER BY "${assertSafeSqlIdent(col)}" ${dir}`;
          }

          const lim = Math.min(Math.max(Number(args.limit ?? 100), 1), 1000);
          const off = Math.max(Number(args.offset ?? 0), 0);

          const res = await ctx.client.query(
            `SELECT * FROM "${safeSchema}"."${safeTable}" ${whereSql} ${orderSql} LIMIT ${lim} OFFSET ${off}`,
            values,
          );
          return res.rows;
        },
      };

      if (pkCol) {
        queryFields[`${tableName}ByPk`] = {
          type: objType,
          args: {
            id: { type: new GraphQLNonNull(GraphQLString) },
            pkColumn: { type: GraphQLString },
          },
          resolve: async (_root, args, ctx) => {
            const safeTable = assertSafeSqlIdent(tableName);
            const safeSchema = assertSafeSqlIdent(ctx.schemaName);
            const col = args.pkColumn ? assertSafeSqlIdent(args.pkColumn) : assertSafeSqlIdent(pkCol);
            const res = await ctx.client.query(
              `SELECT * FROM "${safeSchema}"."${safeTable}" WHERE "${col}" = $1 LIMIT 1`,
              [args.id],
            );
            return res.rows[0] ?? null;
          },
        };
      }

      mutationFields[`insert_${tableName}`] = {
        type: objType,
        args: {
          input: { type: new GraphQLNonNull(inputType) },
        },
        resolve: async (_root, args, ctx) => {
          const safeTable = assertSafeSqlIdent(tableName);
          const safeSchema = assertSafeSqlIdent(ctx.schemaName);
          const entries = Object.entries(args.input || {}).filter(([k]) => colNames.has(k));
          if (entries.length === 0) {
            throw new BadRequestException('Insert input requires at least one valid column');
          }
          const colList = entries.map(([k]) => `"${assertSafeSqlIdent(k)}"`).join(', ');
          const values = entries.map(([, v]) => v);
          const ph = values.map((_, i) => `$${i + 1}`).join(', ');
          const res = await ctx.client.query(
            `INSERT INTO "${safeSchema}"."${safeTable}" (${colList}) VALUES (${ph}) RETURNING *`,
            values,
          );
          const row = res.rows[0];
          if (row) {
            ctx.realtimeEvents.push({ table: safeTable, eventType: 'INSERT', record: row });
          }
          return row ?? null;
        },
      };

      if (pkCol) {
        mutationFields[`update_${tableName}`] = {
          type: objType,
          args: {
            id: { type: new GraphQLNonNull(GraphQLString) },
            pkColumn: { type: GraphQLString },
            input: { type: new GraphQLNonNull(inputType) },
          },
          resolve: async (_root, args, ctx) => {
            const safeTable = assertSafeSqlIdent(tableName);
            const safeSchema = assertSafeSqlIdent(ctx.schemaName);
            const targetPk = args.pkColumn
              ? assertSafeSqlIdent(args.pkColumn)
              : assertSafeSqlIdent(pkCol);
            const entries = Object.entries(args.input || {}).filter(([k]) => colNames.has(k));
            if (entries.length === 0) {
              throw new BadRequestException('Update input requires at least one valid column');
            }
            const values = entries.map(([, v]) => v);
            const sets = entries
              .map(([k], i) => `"${assertSafeSqlIdent(k)}" = $${i + 1}`)
              .join(', ');
            values.push(args.id);
            const res = await ctx.client.query(
              `UPDATE "${safeSchema}"."${safeTable}" SET ${sets} WHERE "${targetPk}" = $${values.length} RETURNING *`,
              values,
            );
            const row = res.rows[0] ?? null;
            if (row) {
              ctx.realtimeEvents.push({
                table: safeTable,
                eventType: 'UPDATE',
                record: row,
                oldRecord: { [targetPk]: args.id },
              });
            }
            return row;
          },
        };

        mutationFields[`delete_${tableName}`] = {
          type: deletePayloadType,
          args: {
            id: { type: new GraphQLNonNull(GraphQLString) },
            pkColumn: { type: GraphQLString },
          },
          resolve: async (_root, args, ctx) => {
            const safeTable = assertSafeSqlIdent(tableName);
            const safeSchema = assertSafeSqlIdent(ctx.schemaName);
            const targetPk = args.pkColumn
              ? assertSafeSqlIdent(args.pkColumn)
              : assertSafeSqlIdent(pkCol);
            const res = await ctx.client.query(
              `DELETE FROM "${safeSchema}"."${safeTable}" WHERE "${targetPk}" = $1 RETURNING *`,
              [args.id],
            );
            const row = res.rows[0] ?? null;
            if (row) {
              ctx.realtimeEvents.push({
                table: safeTable,
                eventType: 'DELETE',
                record: row,
                oldRecord: { [targetPk]: args.id },
              });
            }
            return {
              success: Boolean(row),
              deletedCount: res.rowCount ?? 0,
              deletedRecord: row,
            };
          },
        };
      }
    }

    const queryType = new GraphQLObjectType({
      name: 'Query',
      fields: queryFields,
    });

    const mutationType =
      Object.keys(mutationFields).length > 0
        ? new GraphQLObjectType({
            name: 'Mutation',
            fields: mutationFields,
          })
        : undefined;

    return {
      schema: new GraphQLSchema({
        query: queryType,
        mutation: mutationType,
      }),
      tableCount: tableCols.size,
    };
  }

  async executeGraphQL(
    ctx: ResolvedApiContext,
    payload: {
      query: string;
      variables?: Record<string, any>;
      operationName?: string;
      schema?: string;
    },
    options: { allowMutations?: boolean } = {},
  ): Promise<ExecutionResult> {
    if (!payload.query || typeof payload.query !== 'string') {
      throw new BadRequestException('GraphQL query string is required');
    }

    const safeSchema = this.validateSchemaAccess(payload.schema || 'public', ctx.apiRole);

    // Size, depth and shape limits need no schema: checked before any database work.
    const parsed = parseGraphqlSource(payload.query);
    if ('errors' in parsed) return { errors: parsed.errors };
    const document = parsed.document;
    const documentErrors = checkDocumentLimits(document);
    if (documentErrors) return { errors: documentErrors };

    const operation = getOperationAST(document, payload.operationName);
    if (operation?.operation === 'mutation' && options.allowMutations === false) {
      throw new MethodNotAllowedException('GraphQL mutations must be sent with POST');
    }

    const realtimeEvents: QueuedRealtimeEvent[] = [];

    const result = await this.connectionManager.withTenantTransaction(
      ctx.creds,
      ctx.projectRef,
      ctx,
      async (client): Promise<ExecutionResult> => {
        const { schema: gqlSchema } = await this.introspectAndBuildSchema(
          client,
          safeSchema,
          ctx.apiRole,
        );

        const schemaErrors = validateSchema(gqlSchema);
        if (schemaErrors.length > 0) return { errors: schemaErrors };

        const validationErrors = validate(gqlSchema, document, specifiedRules);
        if (validationErrors.length > 0) return { errors: validationErrors };

        if (operation) {
          const costErrors = checkExecutionCost(gqlSchema, document, operation, payload.variables);
          if (costErrors) return { errors: costErrors };
        }

        return execute({
          schema: gqlSchema,
          document,
          variableValues: payload.variables,
          operationName: payload.operationName,
          contextValue: {
            client,
            schemaName: safeSchema,
            apiRole: ctx.apiRole,
            realtimeEvents,
          } satisfies GqlExecContext,
        });
      },
    );

    if (!result.errors || result.errors.length === 0) {
      for (const ev of realtimeEvents) {
        const recordTenantId =
          typeof ev.record?.tenant_id === 'string' ? ev.record.tenant_id : ctx.tenantId ?? null;
        this.realtimeService.broadcast({
          project: ctx.projectRef,
          tenantId: recordTenantId,
          schema: safeSchema,
          table: ev.table,
          eventType: ev.eventType,
          record: ev.record,
          oldRecord: ev.oldRecord,
        });
      }
    }

    return result;
  }

  async getSchemaSdl(
    ctx: ResolvedApiContext,
    schemaName = 'public',
  ): Promise<{ schema: string; tableCount: number; sdl: string }> {
    const safeSchema = this.validateSchemaAccess(schemaName, ctx.apiRole);

    return this.connectionManager.withTenantTransaction(
      ctx.creds,
      ctx.projectRef,
      ctx,
      async (client) => {
        const { schema, tableCount } = await this.introspectAndBuildSchema(
          client,
          safeSchema,
          ctx.apiRole,
        );
        return {
          schema: safeSchema,
          tableCount,
          sdl: printSchema(schema),
        };
      },
    );
  }
}
