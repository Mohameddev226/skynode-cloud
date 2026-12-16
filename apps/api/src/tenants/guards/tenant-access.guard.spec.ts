import { ExecutionContext, UnauthorizedException } from '@nestjs/common';
import { TenantAccessGuard } from './tenant-access.guard';

/**
 * C2 — a key presented alongside an end-user token must belong to the same
 * project the token was verified for.
 */
describe('TenantAccessGuard key/project consistency', () => {
  const projectsService = { validateApiKey: jest.fn(), findOne: jest.fn() };
  const appAuthService = {
    resolveAndVerifyAccessToken: jest.fn().mockResolvedValue({ payload: { sub: 'user-1', sid: 'session-1' }, projectRef: 'pvictim00001' }),
    assertAccessSessionActiveForProject: jest.fn().mockResolvedValue(undefined),
    resolveProject: jest.fn().mockResolvedValue({ id: 'victim-proj-id', ref: 'pvictim00001', slug: 'victim-app' }),
  };
  const guard = new TenantAccessGuard({ validateSession: jest.fn() } as any, projectsService as any, appAuthService as any);
  const ctx = (req: any): ExecutionContext =>
    ({ switchToHttp: () => ({ getRequest: () => req }) }) as unknown as ExecutionContext;
  const request = () => ({
    params: { identifier: 'pvictim00001' },
    headers: { authorization: 'Bearer user.jwt.token', apikey: 'sky_x' },
    cookies: {},
  });

  it("refuses a token plus another project's key", async () => {
    projectsService.validateApiKey.mockResolvedValue({ projectId: 'attacker-proj-id', ref: 'pattacker001', role: 'anon' });
    const req: any = request();
    await expect(guard.canActivate(ctx(req))).rejects.toBeInstanceOf(UnauthorizedException);
    expect(req.tenantCaller).toBeUndefined();
  });

  it("accepts a token plus the same project's key", async () => {
    projectsService.validateApiKey.mockResolvedValue({ projectId: 'victim-proj-id', ref: 'pvictim00001', role: 'anon' });
    const req: any = request();
    await expect(guard.canActivate(ctx(req))).resolves.toBe(true);
    expect(req.tenantCaller).toMatchObject({ mode: 'authenticated', projectId: 'victim-proj-id', userId: 'user-1' });
  });
});
