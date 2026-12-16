import { ExecutionContext, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { ProjectOwnerGuard, RequestWithOwnedProject } from './project-owner.guard';

/**
 * C2 — ProjectOwnerGuard: a platform user may only reach project-admin and
 * storage endpoints of projects they own.
 */
describe('ProjectOwnerGuard', () => {
  const findMany = jest.fn();
  const guard = new ProjectOwnerGuard({ project: { findMany } } as any);

  const contextFor = (req: Partial<RequestWithOwnedProject>): ExecutionContext =>
    ({
      switchToHttp: () => ({ getRequest: () => req }),
    }) as unknown as ExecutionContext;

  const own = { id: 'aaaaaaaa-0000-4000-8000-000000000001', ref: 'palice000001', slug: 'alice-app', status: 'ACTIVE' };

  beforeEach(() => findMany.mockReset());

  it('refuses (401) a request without a signed-in user, without touching the database', async () => {
    await expect(guard.canActivate(contextFor({ params: { ref: own.ref } } as any))).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    await expect(
      guard.canActivate(contextFor({ params: { ref: own.ref }, user: {} } as any)),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(findMany).not.toHaveBeenCalled();
  });

  it('only ever looks among the signed-in user\'s own, non-deleted projects', async () => {
    findMany.mockResolvedValueOnce([own]);
    const req: any = { params: { ref: 'alice-app' }, user: { userId: 'alice' } };
    await expect(guard.canActivate(contextFor(req))).resolves.toBe(true);

    const where = findMany.mock.calls[0][0].where;
    expect(where.ownerId).toBe('alice');
    expect(where.status).toEqual({ not: 'DELETED' });
    expect(where.OR).toEqual(expect.arrayContaining([{ ref: 'alice-app' }, { slug: 'alice-app' }]));
  });

  it('attaches the resolved project (with its canonical ref) to the request', async () => {
    findMany.mockResolvedValueOnce([own]);
    const req: any = { params: { ref: 'alice-app' }, user: { userId: 'alice' } };
    await guard.canActivate(contextFor(req));
    expect(req.ownedProject).toEqual(own);
  });

  it('accepts the :identifier route parameter as well as :ref', async () => {
    findMany.mockResolvedValueOnce([own]);
    const req: any = { params: { identifier: own.id }, user: { userId: 'alice' } };
    await expect(guard.canActivate(contextFor(req))).resolves.toBe(true);
    expect(findMany.mock.calls[0][0].where.OR).toEqual(expect.arrayContaining([{ id: own.id }]));
  });

  it('answers 404 for a project the user does not own (indistinguishable from a missing one)', async () => {
    findMany.mockResolvedValueOnce([]);
    const req: any = { params: { ref: 'pbob00000001' }, user: { userId: 'alice' } };
    const err = await guard.canActivate(contextFor(req)).catch((e) => e);
    expect(err).toBeInstanceOf(NotFoundException);
    expect(err.message).toBe('Project not found');
    expect(req.ownedProject).toBeUndefined();
  });

  it('resolves a look-alike identifier to the caller\'s own project, never to the project with that ref', async () => {
    // Bob owns a project whose slug is Alice's ref. The owner-scoped lookup can only
    // return Bob's projects, so the canonical ref handed to the handler is Bob's own.
    const bobsSquatter = { id: 'bbbbbbbb-0000-4000-8000-000000000002', ref: 'pbob00000002', slug: 'palice000001', status: 'ACTIVE' };
    findMany.mockResolvedValueOnce([bobsSquatter]);
    const req: any = { params: { ref: 'palice000001' }, user: { userId: 'bob' } };
    await guard.canActivate(contextFor(req));
    expect(findMany.mock.calls[0][0].where.ownerId).toBe('bob');
    expect(req.ownedProject.ref).toBe('pbob00000002');
  });

  it('prefers an exact ref match among the user\'s own projects', async () => {
    const a = { id: 'aaaaaaaa-0000-4000-8000-00000000000a', ref: 'palice000002', slug: 'palice000001', status: 'ACTIVE' };
    findMany.mockResolvedValueOnce([a, own]);
    const req: any = { params: { ref: 'palice000001' }, user: { userId: 'alice' } };
    await guard.canActivate(contextFor(req));
    expect(req.ownedProject.ref).toBe('palice000001');
  });

  it.each([[''], ['x'.repeat(500)], [undefined]])(
    'answers 404 for an unusable identifier (%p) without querying',
    async (ref) => {
      const req: any = { params: { ref }, user: { userId: 'alice' } };
      await expect(guard.canActivate(contextFor(req))).rejects.toBeInstanceOf(NotFoundException);
      expect(findMany).not.toHaveBeenCalled();
    },
  );
});
