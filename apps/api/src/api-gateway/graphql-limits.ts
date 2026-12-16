/**
 * Request-cost limits for the auto-generated GraphQL endpoint.
 *
 * Every table field resolves with its own database query, so a small GraphQL document can
 * ask for a very large amount of work: deep nesting, many aliases, fragments that expand
 * exponentially, or nested lists whose sizes multiply (N+1 queries). These checks reject such
 * documents before they are executed.
 *
 * Two stages:
 *  1. `checkDocumentLimits` - document only, no schema and no database. Runs before the tenant
 *     transaction is opened: source length, token count (via `parseGraphqlSource`), depth,
 *     number of field selections after fragment expansion, introspection shape.
 *  2. `checkExecutionCost` - after standard validation against the per-request schema: estimates
 *     how many database queries and rows the operation can produce, using the same `limit`
 *     defaults and caps as the resolvers.
 */
import {
  DocumentNode,
  FieldNode,
  FragmentDefinitionNode,
  GraphQLCompositeType,
  GraphQLError,
  GraphQLSchema,
  Kind,
  OperationDefinitionNode,
  SelectionSetNode,
  getNamedType,
  getNullableType,
  isCompositeType,
  isInterfaceType,
  isListType,
  isObjectType,
  parse,
} from 'graphql';

export const GRAPHQL_LIMITS = Object.freeze({
  /** Characters in the query document. */
  maxQueryLength: 20_000,
  /** Lexical tokens in the query document (checked by the parser). */
  maxTokens: 5_000,
  /** Nesting depth of data fields (table fields, foreign-key fields). */
  maxDepth: 10,
  /** Nesting depth inside `__schema` / `__type` (the standard introspection query needs 15). */
  maxIntrospectionDepth: 16,
  /** List fields (`types`, `fields`, `args`, ...) along one path inside introspection; `__type` counts as one. */
  maxIntrospectionListNesting: 3,
  /** `__schema` / `__type` selections per document. */
  maxIntrospectionRoots: 5,
  /** Field selections in the document after fragment expansion (aliases count separately). */
  maxFields: 300,
  /** Selections visited while expanding fragments (guards against exponential expansion). */
  maxSelectionVisits: 10_000,
  /** Estimated database queries one operation may cause. */
  maxEstimatedQueries: 2_000,
  /** Estimated rows one operation may read. */
  maxEstimatedRows: 50_000,
});

export type GraphqlLimits = { readonly [K in keyof typeof GRAPHQL_LIMITS]: number };

/** `limit` argument defaults and caps, identical to the resolvers in graphql.service.ts. */
export const ROOT_LIST_LIMIT = Object.freeze({ default: 100, max: 1000 });
export const NESTED_LIST_LIMIT = Object.freeze({ default: 50, max: 500 });

export const GRAPHQL_LIMIT_CODES = Object.freeze({
  tooLarge: 'GRAPHQL_QUERY_TOO_LARGE',
  tooDeep: 'GRAPHQL_QUERY_TOO_DEEP',
  tooComplex: 'GRAPHQL_QUERY_TOO_COMPLEX',
});

const INTROSPECTION_ROOTS = new Set(['__schema', '__type']);
const INTROSPECTION_LIST_FIELDS = new Set([
  'types',
  'fields',
  'inputFields',
  'args',
  'enumValues',
  'interfaces',
  'possibleTypes',
  'directives',
]);

class LimitExceeded extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
  }
}

function limitError(err: LimitExceeded): GraphQLError {
  return new GraphQLError(err.message, { extensions: { code: err.code } });
}

/**
 * Parses a query with the length and token limits applied. Returns the document, or the
 * errors to send back (syntax errors included), in the same shape `graphql()` would.
 */
export function parseGraphqlSource(
  source: string,
  limits: GraphqlLimits = GRAPHQL_LIMITS,
): { document: DocumentNode } | { errors: GraphQLError[] } {
  if (source.length > limits.maxQueryLength) {
    return {
      errors: [
        new GraphQLError(
          `Query is too large: ${source.length} characters (limit ${limits.maxQueryLength})`,
          { extensions: { code: GRAPHQL_LIMIT_CODES.tooLarge } },
        ),
      ],
    };
  }
  try {
    return { document: parse(source, { maxTokens: limits.maxTokens }) };
  } catch (err) {
    if (err instanceof GraphQLError) {
      if (/contains more th\w* \d+ tokens/i.test(err.message)) {
        return {
          errors: [
            new GraphQLError(`Query is too large: more than ${limits.maxTokens} tokens`, {
              extensions: { code: GRAPHQL_LIMIT_CODES.tooLarge },
            }),
          ],
        };
      }
      return { errors: [err] };
    }
    throw err;
  }
}

function fragmentsOf(document: DocumentNode): Map<string, FragmentDefinitionNode> {
  const fragments = new Map<string, FragmentDefinitionNode>();
  for (const def of document.definitions) {
    if (def.kind === Kind.FRAGMENT_DEFINITION && !fragments.has(def.name.value)) {
      fragments.set(def.name.value, def);
    }
  }
  return fragments;
}

/**
 * Document-only checks (no schema, no database). Returns the errors to send back, or null.
 * Unknown fragments and fragment cycles are skipped here; standard validation reports them.
 */
export function checkDocumentLimits(
  document: DocumentNode,
  limits: GraphqlLimits = GRAPHQL_LIMITS,
): GraphQLError[] | null {
  const fragments = fragmentsOf(document);
  let fields = 0;
  let visits = 0;
  let introspectionRoots = 0;

  const walk = (
    selectionSet: SelectionSetNode,
    depth: number,
    introspection: boolean,
    listNesting: number,
    expanding: Set<string>,
  ): void => {
    for (const selection of selectionSet.selections) {
      if (++visits > limits.maxSelectionVisits) {
        throw new LimitExceeded(
          `Query is too complex: fragment expansion exceeds ${limits.maxSelectionVisits} selections`,
          GRAPHQL_LIMIT_CODES.tooComplex,
        );
      }
      if (selection.kind === Kind.FIELD) {
        const name = selection.name.value;
        if (++fields > limits.maxFields) {
          throw new LimitExceeded(
            `Query is too complex: more than ${limits.maxFields} field selections`,
            GRAPHQL_LIMIT_CODES.tooComplex,
          );
        }
        let inIntrospection = introspection;
        let nesting = listNesting;
        if (!introspection && INTROSPECTION_ROOTS.has(name)) {
          inIntrospection = true;
          nesting = name === '__type' ? 1 : 0;
          if (++introspectionRoots > limits.maxIntrospectionRoots) {
            throw new LimitExceeded(
              `Query is too complex: more than ${limits.maxIntrospectionRoots} introspection selections`,
              GRAPHQL_LIMIT_CODES.tooComplex,
            );
          }
        } else if (introspection && INTROSPECTION_LIST_FIELDS.has(name)) {
          nesting += 1;
          if (nesting > limits.maxIntrospectionListNesting) {
            throw new LimitExceeded(
              `Introspection query is too complex: more than ${limits.maxIntrospectionListNesting} nested lists`,
              GRAPHQL_LIMIT_CODES.tooComplex,
            );
          }
        }
        const fieldDepth = depth + 1;
        const maxDepth = inIntrospection ? limits.maxIntrospectionDepth : limits.maxDepth;
        if (fieldDepth > maxDepth) {
          throw new LimitExceeded(
            `Query is too deep: depth ${fieldDepth} exceeds the limit of ${maxDepth}`,
            GRAPHQL_LIMIT_CODES.tooDeep,
          );
        }
        if (selection.selectionSet) {
          walk(selection.selectionSet, fieldDepth, inIntrospection, nesting, expanding);
        }
      } else if (selection.kind === Kind.INLINE_FRAGMENT) {
        walk(selection.selectionSet, depth, introspection, listNesting, expanding);
      } else {
        const name = selection.name.value;
        const fragment = fragments.get(name);
        if (!fragment || expanding.has(name)) continue;
        expanding.add(name);
        walk(fragment.selectionSet, depth, introspection, listNesting, expanding);
        expanding.delete(name);
      }
    }
  };

  try {
    for (const def of document.definitions) {
      if (def.kind === Kind.OPERATION_DEFINITION) {
        walk(def.selectionSet, 0, false, 0, new Set());
      }
    }
  } catch (err) {
    if (err instanceof LimitExceeded) return [limitError(err)];
    throw err;
  }
  return null;
}

function variableDefaults(operation: OperationDefinitionNode): Map<string, unknown> {
  const defaults = new Map<string, unknown>();
  for (const def of operation.variableDefinitions ?? []) {
    const value = def.defaultValue;
    if (value?.kind === Kind.INT) defaults.set(def.variable.name.value, Number(value.value));
  }
  return defaults;
}

/**
 * Estimates the database work of the selected operation of a document that has already passed
 * standard validation against `schema`. Returns the errors to send back, or null.
 */
export function checkExecutionCost(
  schema: GraphQLSchema,
  document: DocumentNode,
  operation: OperationDefinitionNode,
  variables: Record<string, unknown> | null | undefined,
  limits: GraphqlLimits = GRAPHQL_LIMITS,
): GraphQLError[] | null {
  const fragments = fragmentsOf(document);
  const defaults = variableDefaults(operation);
  const queryType = schema.getQueryType();
  const rootType =
    operation.operation === 'mutation'
      ? schema.getMutationType()
      : operation.operation === 'subscription'
        ? schema.getSubscriptionType()
        : queryType;
  if (!rootType) return null;

  let queries = 0;
  let rows = 0;

  const limitFor = (field: FieldNode, root: boolean): number => {
    const bounds = root ? ROOT_LIST_LIMIT : NESTED_LIST_LIMIT;
    const arg = field.arguments?.find((a) => a.name.value === 'limit');
    let requested: unknown;
    if (arg?.value.kind === Kind.INT) {
      requested = Number(arg.value.value);
    } else if (arg?.value.kind === Kind.VARIABLE) {
      const name = arg.value.name.value;
      requested =
        variables && Object.prototype.hasOwnProperty.call(variables, name)
          ? variables[name]
          : defaults.get(name);
    }
    const n = typeof requested === 'number' && Number.isFinite(requested) ? requested : bounds.default;
    return Math.min(Math.max(Math.trunc(n), 1), bounds.max);
  };

  const check = () => {
    if (queries > limits.maxEstimatedQueries) {
      throw new LimitExceeded(
        `Query is too complex: it could run about ${queries} database queries (limit ${limits.maxEstimatedQueries}). Lower the limit arguments of nested lists or select fewer nested fields.`,
        GRAPHQL_LIMIT_CODES.tooComplex,
      );
    }
    if (rows > limits.maxEstimatedRows) {
      throw new LimitExceeded(
        `Query is too complex: it could read about ${rows} rows (limit ${limits.maxEstimatedRows}). Lower the limit arguments or use pagination.`,
        GRAPHQL_LIMIT_CODES.tooComplex,
      );
    }
  };

  const walk = (
    selectionSet: SelectionSetNode,
    parentType: GraphQLCompositeType,
    calls: number,
    expanding: Set<string>,
  ): void => {
    for (const selection of selectionSet.selections) {
      if (selection.kind === Kind.FIELD) {
        const name = selection.name.value;
        if (name.startsWith('__')) continue; // __typename and introspection: no database work
        if (!isObjectType(parentType) && !isInterfaceType(parentType)) continue;
        const def = parentType.getFields()[name];
        if (!def) continue;
        const named = getNamedType(def.type);
        if (!isCompositeType(named)) continue; // scalar column: already read with its row
        const isList = isListType(getNullableType(def.type));
        const perCall = isList ? limitFor(selection, parentType === queryType) : 1;
        queries += calls;
        rows += calls * perCall;
        check();
        if (selection.selectionSet) {
          walk(selection.selectionSet, named, calls * perCall, expanding);
        }
      } else if (selection.kind === Kind.INLINE_FRAGMENT) {
        const cond = selection.typeCondition
          ? schema.getType(selection.typeCondition.name.value)
          : parentType;
        if (cond && isCompositeType(cond)) walk(selection.selectionSet, cond, calls, expanding);
      } else {
        const name = selection.name.value;
        const fragment = fragments.get(name);
        if (!fragment || expanding.has(name)) continue;
        const cond = schema.getType(fragment.typeCondition.name.value);
        if (!cond || !isCompositeType(cond)) continue;
        expanding.add(name);
        walk(fragment.selectionSet, cond, calls, expanding);
        expanding.delete(name);
      }
    }
  };

  try {
    walk(operation.selectionSet, rootType, 1, new Set());
  } catch (err) {
    if (err instanceof LimitExceeded) return [limitError(err)];
    throw err;
  }
  return null;
}
