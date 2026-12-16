import {
  findFirstByProjectIdentifier,
  pickProjectByIdentifier,
  projectIdentifierConditions,
  projectIdentifierMatchesInOrder,
} from './project-identifier.util';

describe('project identifier resolution', () => {
  const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

  it('orders the ways an identifier can name a project: ref, id (UUID only), slug', () => {
    expect(projectIdentifierMatchesInOrder('pabc12345678')).toEqual([{ ref: 'pabc12345678' }, { slug: 'pabc12345678' }]);
    expect(projectIdentifierMatchesInOrder(uuid(1))).toEqual([{ ref: uuid(1) }, { id: uuid(1) }, { slug: uuid(1) }]);
  });

  it('prefers ref over id over slug when several projects match', () => {
    const X = uuid(99); // UUID-shaped, so all three kinds of match are possible
    const byRef = { id: uuid(1), ref: X, slug: 'a' };
    const byId = { id: X, ref: 'p2', slug: 'b' };
    const bySlug = { id: uuid(3), ref: 'p3', slug: X };
    expect(pickProjectByIdentifier([bySlug, byId, byRef], X)).toBe(byRef);
    expect(pickProjectByIdentifier([bySlug, byId], X)).toBe(byId);
    expect(pickProjectByIdentifier([bySlug], X)).toBe(bySlug);
    expect(pickProjectByIdentifier([], X)).toBeNull();
  });

  it('only treats an identifier as an id when it is UUID-shaped', () => {
    const notUuid = 'X';
    const byId = { id: notUuid, ref: 'p2', slug: 'b' };
    expect(pickProjectByIdentifier([byId], notUuid)).toBeNull();
  });

  it('both resolution strategies always agree (randomised look-alike data)', async () => {
    let seed = 42;
    const rand = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % n;
    };
    const tokens = ['pa0000000001', 'pb0000000002', 'my-app', uuid(7), uuid(8)];
    for (let round = 0; round < 500; round++) {
      // Unique refs, ids and slugs per round, but values may collide across columns.
      const shuffled = (vals: string[]) => [...vals].sort(() => rand(3) - 1);
      const refs = shuffled(tokens), ids = shuffled([uuid(7), uuid(8), uuid(9), 'pa0000000001', 'id-x']), slugs = shuffled(tokens);
      const rows = [0, 1, 2].map((i) => ({ id: ids[i]!, ref: refs[i]!, slug: slugs[i]! }));
      const identifier = tokens[rand(tokens.length)]!;

      const candidates = rows.filter((r) =>
        projectIdentifierConditions(identifier).some((c) => Object.entries(c).every(([k, v]) => (r as any)[k] === v)),
      );
      const picked = pickProjectByIdentifier(candidates, identifier);
      const sequential = await findFirstByProjectIdentifier(identifier, async (match) =>
        rows.find((r) => Object.entries(match).every(([k, v]) => (r as any)[k] === v)) ?? null,
      );
      expect(sequential).toBe(picked);
      if (rows.some((r) => r.ref === identifier)) expect(picked?.ref).toBe(identifier);
    }
  });

  it('stops at the first hit and never queries for unusable identifiers', async () => {
    const find = jest.fn(async (m: any) => ('ref' in m ? { id: 'a' } : null));
    await expect(findFirstByProjectIdentifier('pabc12345678', find)).resolves.toEqual({ id: 'a' });
    expect(find).toHaveBeenCalledTimes(1);
    find.mockClear();
    await expect(findFirstByProjectIdentifier('', find)).resolves.toBeNull();
    await expect(findFirstByProjectIdentifier('x'.repeat(500), find)).resolves.toBeNull();
    expect(find).not.toHaveBeenCalled();
  });
});
