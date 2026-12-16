import { UnauthorizedException } from '@nestjs/common';
import * as jwt from 'jsonwebtoken';
import { AppAuthService } from '../app-auth.service';
import { ProjectAppAuthGuard } from './project-app-auth.guard';

jest.mock('../../common/utils/crypto.util', () => ({
  encrypt: jest.fn((s: string) => `enc:${s}`),
  decrypt: jest.fn(() => 'decrypted-password'),
}));

/**
 * Stage 5 — end-user routes accept only live ACCESS tokens. Uses the real AppAuthService
 * (real signing and verification); only the database and the control plane are faked.
 */
describe('ProjectAppAuthGuard (access tokens only, live sessions only)', () => {
  const REF = 'ptest1234567';
  const USER = '0b0b0b0b-1111-4111-8111-111111111111';
  const SESSION = '5e551011-2222-4222-8222-222222222222';
  const secret = `guard-test-secret:${REF}`;
  const sign = (claims: object, opts: jwt.SignOptions = {}) =>
    jwt.sign(claims, secret, { expiresIn: 3600, issuer: `skynode:${REF}`, algorithm: 'HS256', ...opts });

  let sessionRows: Array<{ is_banned: boolean }>;
  const client = {
    query: jest.fn(async (sql: string, _params?: unknown[]) => (sql.includes("FROM auth.sessions") ? { rows: sessionRows } : { rows: [] })),
  };
  const config = { get: jest.fn((key: string, def?: unknown) => (key === 'JWT_SECRET' ? 'guard-test-secret' : def)) };
  const connManager = { withClient: jest.fn((_creds: unknown, fn: (c: unknown) => unknown) => fn(client)) };
  const prisma = {
    project: {
      findMany: jest.fn().mockResolvedValue([
        { id: 'proj-1', ownerId: 'owner-1', ref: REF, slug: 'app', status: 'ACTIVE', dbHost: 'h', dbPort: 5432, dbName: 'd', dbUser: 'u', dbPasswordEnc: 'x' },
      ]),
    },
  };
  const service = new AppAuthService(config as any, connManager as any, prisma as any);
  const guard = new ProjectAppAuthGuard(service);
  const run = (token: string) => {
    const req: any = { headers: { authorization: `Bearer ${token}` }, params: { ref: REF } };
    const ctx: any = { switchToHttp: () => ({ getRequest: () => req }) };
    return { req, result: guard.canActivate(ctx) };
  };

  beforeEach(() => {
    sessionRows = [{ is_banned: false }];
    client.query.mockClear();
  });

  it('accepts an access token whose session is live, and exposes user + session', async () => {
    const { req, result } = run(sign({ type: 'access', sub: USER, sid: SESSION, email: 'u@example.com' }));
    await expect(result).resolves.toBe(true);
    expect(req.appAuth).toMatchObject({ userId: USER, sessionId: SESSION, projectRef: REF });
    expect(client.query.mock.calls[0]?.[1]).toEqual([SESSION, USER]);
  });

  it('accepts access tokens minted before the "type" claim existed', async () => {
    await expect(run(sign({ sub: USER, sid: SESSION })).result).resolves.toBe(true);
  });

  it('refuses the MFA-challenge token a password alone produces (MFA bypass)', async () => {
    const challenge = service.signMfaChallengeToken(USER, REF);
    await expect(run(challenge).result).rejects.toThrow(UnauthorizedException);
    expect(client.query).not.toHaveBeenCalled();
  });

  it.each([
    ['refresh-type JWT', { sub: USER, sid: SESSION, type: 'refresh' }],
    ['token without sid', { sub: USER }],
    ['token without sub', { sid: SESSION }],
    ['non-UUID sid', { sub: USER, sid: "x' OR '1'='1" }],
  ])('refuses a %s', async (_label, claims) => {
    await expect(run(sign(claims)).result).rejects.toThrow(UnauthorizedException);
  });

  it('refuses tokens for another project, expired tokens and wrong algorithms', async () => {
    await expect(run(sign({ sub: USER, sid: SESSION }, { issuer: 'skynode:pother000000' })).result).rejects.toThrow(UnauthorizedException);
    await expect(run(sign({ sub: USER, sid: SESSION }, { expiresIn: -10 })).result).rejects.toThrow(UnauthorizedException);
    const none = jwt.sign({ sub: USER, sid: SESSION }, '', { algorithm: 'none', issuer: `skynode:${REF}` } as any);
    await expect(run(none).result).rejects.toThrow(UnauthorizedException);
  });

  it('refuses a token whose session was logged out / revoked / reset', async () => {
    sessionRows = [];
    await expect(run(sign({ type: 'access', sub: USER, sid: SESSION })).result).rejects.toThrow('Session is no longer valid');
  });

  it('refuses a token of a banned user', async () => {
    sessionRows = [{ is_banned: true }];
    await expect(run(sign({ type: 'access', sub: USER, sid: SESSION })).result).rejects.toThrow(UnauthorizedException);
  });

  it('newly issued access tokens carry type "access"', () => {
    const pair = (service as any).buildTokenPair({ id: USER, email: 'u@example.com' }, SESSION, REF);
    expect(jwt.decode(pair.access_token)).toMatchObject({ type: 'access', sub: USER, sid: SESSION });
  });
});
