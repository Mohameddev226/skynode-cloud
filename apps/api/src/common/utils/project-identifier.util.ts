/**
 * Project identifiers in URLs may be a project's ref, its UUID or its slug.
 *
 * Slugs are derived from user-chosen project names, so a slug can be made to
 * look exactly like another project's ref (or id). Every lookup by identifier
 * must therefore resolve deterministically — ref first, then id, then slug —
 * instead of taking whichever row the database happens to return first.
 *
 * Two equivalent ways to apply that precedence are provided:
 *  - `projectIdentifierConditions` + `pickProjectByIdentifier`: one query that
 *    fetches every candidate (at most 3: ref, id and slug are each unique), then
 *    picks in memory;
 *  - `findFirstByProjectIdentifier`: one exact-match query per kind, in order,
 *    stopping at the first hit.
 * Both derive their order from `projectIdentifierMatchesInOrder`.
 */
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Longest identifier worth looking up (slugs are at most 64 characters). */
const MAX_IDENTIFIER_LENGTH = 128;

export type ProjectIdentifierCondition = { id: string } | { slug: string } | { ref: string };

export interface ProjectIdentity {
  id: string;
  ref: string;
  slug: string;
}

export function isUuid(value: string): boolean {
  return UUID_REGEX.test(value);
}

/** True when the value can be used as a project identifier at all. */
export function isLookupableIdentifier(identifier: unknown): identifier is string {
  return (
    typeof identifier === 'string' &&
    identifier.length > 0 &&
    identifier.length <= MAX_IDENTIFIER_LENGTH
  );
}

/** The ways an identifier can name a project, most specific first: ref, id (if UUID-shaped), slug. */
export function projectIdentifierMatchesInOrder(identifier: string): ProjectIdentifierCondition[] {
  const order: ProjectIdentifierCondition[] = [{ ref: identifier }];
  if (isUuid(identifier)) order.push({ id: identifier });
  order.push({ slug: identifier });
  return order;
}

/** Prisma `OR` conditions matching every project the identifier could name. */
export function projectIdentifierConditions(identifier: string): ProjectIdentifierCondition[] {
  return projectIdentifierMatchesInOrder(identifier);
}

function rowMatches(row: ProjectIdentity, condition: ProjectIdentifierCondition): boolean {
  if ('ref' in condition) return row.ref === condition.ref;
  if ('id' in condition) return row.id === condition.id;
  return row.slug === condition.slug;
}

/**
 * Picks the project an identifier refers to from the rows matched by
 * `projectIdentifierConditions`: an exact ref match wins, then an id match,
 * then a slug match.
 */
export function pickProjectByIdentifier<T extends ProjectIdentity>(
  rows: readonly T[] | null | undefined,
  identifier: string,
): T | null {
  if (!rows || rows.length === 0) return null;
  for (const condition of projectIdentifierMatchesInOrder(identifier)) {
    const hit = rows.find((row) => rowMatches(row, condition));
    if (hit) return hit;
  }
  return null;
}

/**
 * Runs `find` with one exact-match condition at a time — ref, then id, then
 * slug — and returns the first hit, so a look-alike slug can never shadow a ref.
 * Callers add their own filters (owner, status) inside `find`.
 */
export async function findFirstByProjectIdentifier<T>(
  identifier: string,
  find: (match: ProjectIdentifierCondition) => PromiseLike<T | null>,
): Promise<T | null> {
  if (!isLookupableIdentifier(identifier)) return null;
  for (const match of projectIdentifierMatchesInOrder(identifier)) {
    const hit = await find(match);
    if (hit) return hit;
  }
  return null;
}
