import { Test } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { AppAuthExtensionsService } from './app-auth-extensions.service';
import { AppAuthService } from './app-auth.service';
import { MailService } from '../mail/mail.service';
import {
  buildOtpAuthUri,
  decodeBase32,
  encodeBase32,
  generateBackupCodes,
  generateTotpCode,
  generateTotpSecret,
  verifyTotpCode,
} from './utils/totp.util';
import { assertOAuthProvider, buildOAuthAuthorizeUrl } from './utils/oauth.util';

jest.mock('../common/utils/crypto.util', () => ({
  encrypt: jest.fn((s: string) => `enc:${s}`),
  decrypt: jest.fn((s: string) => (s.startsWith('enc:') ? s.slice(4) : s)),
}));

describe('Phase 6 Auth Extensions (Magic Link, OAuth Providers, TOTP MFA, Sessions)', () => {
  let service: AppAuthExtensionsService;

  const mockClient = { query: jest.fn() };
  const fakeProject = { id: 'proj-1', ref: 'ptest1234567', slug: 'demo-app' };

  const mockAppAuthService = {
    withProjectClient: jest.fn((_id: string, fn: any) => fn(mockClient, fakeProject.ref, fakeProject)),
    ensureSchema: jest.fn().mockResolvedValue(undefined),
    resolveProjectForOwner: jest.fn().mockResolvedValue({
      id: fakeProject.id,
      ref: fakeProject.ref,
      slug: fakeProject.slug,
      creds: {},
    }),
    signMfaChallengeToken: jest.fn((userId: string) => `mfa-jwt:${userId}`),
    verifyMfaChallengeToken: jest.fn((token: string) => {
      if (!token.startsWith('mfa-jwt:')) throw new UnauthorizedException('Invalid MFA token');
      return { userId: token.slice('mfa-jwt:'.length) };
    }),
    issueSessionForUser: jest.fn(async (_c: any, _ref: string, user: any) => ({
      access_token: `access:${user.id}`,
      refresh_token: `refresh:${user.id}`,
      token_type: 'bearer' as const,
      expires_in: 3600,
      user,
      active_tenant: null,
      tenants: [],
    })),
  };

  // Values the mocked ConfigService returns; tests may change them (restored after each test).
  const configEnv: Record<string, string | undefined> = { NODE_ENV: 'test' };
  const LOCAL_DEV_TOKENS = { NODE_ENV: 'development', AUTH_EXPOSE_DEV_TOKENS: 'true', API_URL: 'http://localhost:4000' };
  afterEach(() => {
    for (const k of Object.keys(configEnv)) delete configEnv[k];
    configEnv.NODE_ENV = 'test';
  });

  const mockConfig = {
    get: jest.fn((key: string, def?: string) => {
      if (key === 'APP_URL') return 'http://localhost:4000';
      if (key === 'DASHBOARD_URL') return 'http://localhost:3000';
      if (key === 'CORS_ORIGINS') return 'http://localhost:3000,https://app.example.com';
      if (key in configEnv) return configEnv[key];
      return def;
    }),
  };

  const mockMailService = {
    sendMagicLinkEmail: jest.fn().mockResolvedValue(undefined),
  };

  beforeEach(async () => {
    const module = await Test.createTestingModule({
      providers: [
        AppAuthExtensionsService,
        { provide: AppAuthService, useValue: mockAppAuthService },
        { provide: ConfigService, useValue: mockConfig },
        { provide: MailService, useValue: mockMailService },
      ],
    }).compile();

    service = module.get(AppAuthExtensionsService);
    jest.clearAllMocks();
  });

  describe('TOTP & OAuth Utilities', () => {
    it('round-trips Base32 encoding/decoding and verifies RFC 6238 codes', () => {
      const raw = Buffer.from('12345678901234567890', 'ascii');
      const encoded = encodeBase32(raw);
      expect(decodeBase32(encoded).toString('ascii')).toBe('12345678901234567890');

      const secret = generateTotpSecret();
      const nowMs = 1_700_000_000_000;
      const step = Math.floor(nowMs / 1000 / 30);
      const code = generateTotpCode(secret, step);
      expect(code).toMatch(/^\d{6}$/);
      expect(verifyTotpCode(secret, code, 1, nowMs)).toBe(step);
      expect(verifyTotpCode(secret, '000000', 0, nowMs)).not.toBe(step + 1);
      expect(verifyTotpCode(secret, 'abc')).toBeNull();
    });

    it('generates otpauth URI and formatted backup codes', () => {
      const secret = generateTotpSecret();
      const uri = buildOtpAuthUri({ secret, email: 'u@example.com', issuer: 'SkyNode' });
      expect(uri).toContain('otpauth://totp/SkyNode:u%40example.com');
      expect(uri).toContain(`secret=${secret}`);

      const codes = generateBackupCodes(8);
      expect(codes).toHaveLength(8);
      expect(codes[0]).toMatch(/^[A-F0-9]{4}-[A-F0-9]{4}$/);
    });

    it('validates supported OAuth providers and builds authorize URLs', () => {
      expect(assertOAuthProvider('google')).toBe('google');
      expect(assertOAuthProvider('github')).toBe('github');
      expect(assertOAuthProvider('discord')).toBe('discord');
      expect(() => assertOAuthProvider('unknown')).toThrow(BadRequestException);

      const url = buildOAuthAuthorizeUrl('google', {
        clientId: 'gid-123',
        redirectUri: 'http://localhost:4000/callback',
        state: 'csrf-state',
      });
      expect(url).toContain('https://accounts.google.com/o/oauth2/v2/auth');
      expect(url).toContain('client_id=gid-123');
      expect(url).toContain('state=csrf-state');
    });
  });

  describe('Magic Link & Email OTP', () => {
    it.each([
      ['NODE_ENV unset', {}],
      ['NODE_ENV=test', { NODE_ENV: 'test', AUTH_EXPOSE_DEV_TOKENS: 'true', API_URL: 'http://localhost:4000' }],
      ['NODE_ENV=production', { NODE_ENV: 'production', AUTH_EXPOSE_DEV_TOKENS: 'true', API_URL: 'http://localhost:4000' }],
      ['development without AUTH_EXPOSE_DEV_TOKENS', { NODE_ENV: 'development', API_URL: 'http://localhost:4000' }],
      ['development + flag on a public API_URL', { NODE_ENV: 'development', AUTH_EXPOSE_DEV_TOKENS: 'true', API_URL: 'https://api.example.com' }],
    ])('C3: %s -> the response never carries the magic token or the one-time code', async (_label, env) => {
      for (const k of Object.keys(configEnv)) delete configEnv[k];
      Object.assign(configEnv, env);
      mockClient.query
        .mockResolvedValueOnce({ rows: [{ enabled: true, redirect_url: null }] }) // provider cfg
        .mockResolvedValueOnce({ rowCount: 1 }); // insert magic_links

      const res = await service.sendMagicLink('ptest1234567', { email: 'victim@example.com' });

      expect(res).toEqual({ message: expect.any(String) });
      // The mail still goes out with a real code; only the HTTP response stays clean.
      expect(mockMailService.sendMagicLinkEmail).toHaveBeenCalledWith(
        'victim@example.com',
        expect.stringContaining('token='),
        expect.stringMatching(/^\d{6}$/),
      );
    });

    it('sends magic link and returns dev token + OTP (explicit local development only) while blocking untrusted redirects', async () => {
      Object.assign(configEnv, LOCAL_DEV_TOKENS);
      // Mock provider config query for the evil-redirect calls
      mockClient.query
        .mockResolvedValueOnce({ rows: [{ enabled: true, redirect_url: null }] }); // provider cfg for 1st evil call
      await expect(
        service.sendMagicLink('ptest1234567', {
          email: 'user@example.com',
          redirect_to: 'https://evil.attacker.com/steal',
        }),
      ).rejects.toThrow(BadRequestException);

      mockClient.query
        .mockResolvedValueOnce({ rows: [{ enabled: true, redirect_url: null }] }); // provider cfg for 2nd evil call
      await expect(
        service.sendMagicLink('ptest1234567', {
          email: 'user@example.com',
          redirect_to: '//evil.com/steal',
        }),
      ).rejects.toThrow(BadRequestException);

      mockClient.query
        .mockResolvedValueOnce({ rows: [{ enabled: true, redirect_url: null }] }) // provider cfg
        .mockResolvedValueOnce({ rowCount: 1 }); // insert magic_links

      const res = await service.sendMagicLink('ptest1234567', {
        email: 'User@Example.com',
        redirect_to: 'https://app.example.com/callback',
      });

      expect(res.magic_token).toBeDefined();
      expect(res.otp_code).toMatch(/^\d{6}$/);
      expect(mockMailService.sendMagicLinkEmail).toHaveBeenCalledWith(
        'user@example.com',
        expect.stringContaining('https://app.example.com/callback?token='),
        res.otp_code,
      );
    });

    it('blocks magic link sending when provider is disabled', async () => {
      mockClient.query.mockResolvedValueOnce({ rows: [{ enabled: false, redirect_url: null }] });

      await expect(
        service.sendMagicLink('ptest1234567', { email: 'user@example.com' }),
      ).rejects.toThrow(ForbiddenException);
    });

    it('verifies OTP, increments attempt on mismatch, and auto-creates user on valid OTP', async () => {
      const { createHash } = require('crypto');
      const expectedOtp = '482910';
      const otpHash = createHash('sha256').update(expectedOtp).digest('hex');

      // Wrong OTP increments attempts
      mockClient.query
        .mockResolvedValueOnce({
          rows: [{ id: 'ml-1', email: 'newuser@example.com', otp_hash: otpHash, tenant_id: null, attempts: 0 }],
        })
        .mockResolvedValueOnce({ rowCount: 1 });

      await expect(
        service.verifyMagicLink('ptest1234567', { email: 'newuser@example.com', otp: '000000' }),
      ).rejects.toThrow(UnauthorizedException);
      expect(mockClient.query.mock.calls[1][0]).toContain('attempts = attempts + 1');

      // Correct OTP consumes link, inserts user, checks MFA, and issues session
      const createdUser = { id: 'u-magic', email: 'newuser@example.com', is_banned: false };
      mockClient.query
        .mockResolvedValueOnce({
          rows: [{ id: 'ml-1', email: 'newuser@example.com', otp_hash: otpHash, tenant_id: null, attempts: 1 }],
        })
        .mockResolvedValueOnce({ rows: [{ id: 'ml-1', email: 'newuser@example.com', tenant_id: null }] })
        .mockResolvedValueOnce({ rows: [] }) // update existing user -> none
        .mockResolvedValueOnce({ rows: [createdUser] }) // insert passwordless user
        .mockResolvedValueOnce({ rows: [] }); // isUserMfaEnabled

      const authRes = await service.verifyMagicLink('ptest1234567', {
        email: 'newuser@example.com',
        otp: expectedOtp,
      });

      expect((authRes as any).access_token).toBe('access:u-magic');
      expect(mockAppAuthService.issueSessionForUser).toHaveBeenCalled();
    });
  });

  describe('Provider Configuration & OAuth Start', () => {
    it('prevents enabling OAuth without client credentials and encrypts secret on save', async () => {
      mockClient.query.mockResolvedValueOnce({ rows: [] });

      await expect(
        service.upsertProvider('ptest1234567', 'owner-1', 'google', { enabled: true }),
      ).rejects.toThrow(BadRequestException);

      mockClient.query
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({
          rows: [
            {
              provider: 'google',
              enabled: true,
              client_id: 'google-client-1',
              client_secret_enc: 'enc:super-secret',
              scopes: ['openid', 'email'],
              redirect_url: 'http://localhost:3000/auth/cb',
              updated_at: new Date(),
            },
          ],
        });

      const saved = await service.upsertProvider('ptest1234567', 'owner-1', 'google', {
        enabled: true,
        client_id: 'google-client-1',
        client_secret: 'super-secret',
        scopes: ['openid', 'email'],
        redirect_url: 'http://localhost:3000/auth/cb',
      });

      expect(saved.enabled).toBe(true);
      expect(saved.has_client_secret).toBe(true);
      expect(saved.callback_url).toBe(
        'http://localhost:4000/api/v1/projects/ptest1234567/auth/oauth/google/callback',
      );
      expect(mockClient.query.mock.calls[2][1][3]).toBe('enc:super-secret');
    });
  });

  describe('TOTP MFA Enrollment, Replay Protection, & Backup Codes', () => {
    it('enrolls MFA, verifies code + issues backup codes, enforces replay guard, and accepts backup code', async () => {
      // 1. enrollMfa
      mockClient.query
        .mockResolvedValueOnce({ rows: [{ email: 'alice@example.com' }] })
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [{ id: 'factor-1' }] });

      const enrolled = await service.enrollMfa('ptest1234567', 'user-1');
      expect(enrolled.factor_id).toBe('factor-1');
      expect(enrolled.otpauth_uri).toContain('otpauth://totp/');

      const secret = enrolled.secret;
      const currentStep = Math.floor(Date.now() / 1000 / 30);
      const validCode = generateTotpCode(secret, currentStep);

      // 2. verifyMfaEnrollment
      mockClient.query
        .mockResolvedValueOnce({ rows: [{ secret_enc: `enc:${secret}`, enabled: false }] })
        .mockResolvedValueOnce({ rowCount: 1 });

      const verified = await service.verifyMfaEnrollment('ptest1234567', 'user-1', validCode);
      expect(verified.enabled).toBe(true);
      expect(verified.backup_codes).toHaveLength(8);

      const { createHash } = require('crypto');
      const backupHashes = verified.backup_codes.map((c) =>
        createHash('sha256').update(c.replace(/-/g, '')).digest('hex'),
      );

      // 3. Replay rejection on verifyMfaChallenge if same TOTP step already used
      mockClient.query
        .mockResolvedValueOnce({ rows: [{ id: 'user-1', email: 'alice@example.com', is_banned: false }] })
        .mockResolvedValueOnce({
          rows: [
            {
              secret_enc: `enc:${secret}`,
              enabled: true,
              last_used_step: currentStep,
              backup_codes_hashes: backupHashes,
            },
          ],
        });

      await expect(
        service.verifyMfaChallenge('ptest1234567', 'mfa-jwt:user-1', validCode),
      ).rejects.toThrow(UnauthorizedException);

      // 4. Consuming single-use backup code succeeds
      mockClient.query
        .mockResolvedValueOnce({ rows: [{ id: 'user-1', email: 'alice@example.com', is_banned: false }] })
        .mockResolvedValueOnce({
          rows: [
            {
              secret_enc: `enc:${secret}`,
              enabled: true,
              last_used_step: currentStep,
              backup_codes_hashes: backupHashes,
            },
          ],
        })
        .mockResolvedValueOnce({ rowCount: 1 });

      const challengeTokens = await service.verifyMfaChallenge(
        'ptest1234567',
        'mfa-jwt:user-1',
        verified.backup_codes[0]!,
      );
      expect(challengeTokens.access_token).toBe('access:user-1');
    });
  });

  describe('Session Management', () => {
    it('lists user sessions marking is_current and revokes single or other sessions', async () => {
      mockClient.query.mockResolvedValueOnce({
        rows: [
          { id: 'sess-1', user_id: 'u-1', active_tenant_id: null, user_agent: 'Chrome', ip: '1.2.3.4' },
          { id: 'sess-2', user_id: 'u-1', active_tenant_id: null, user_agent: 'Safari', ip: '5.6.7.8' },
        ],
      });

      const list = await service.listUserSessions('ptest1234567', 'u-1', 'sess-1');
      expect(list[0]!.is_current).toBe(true);
      expect(list[1]!.is_current).toBe(false);

      mockClient.query.mockResolvedValueOnce({ rowCount: 0 });
      await expect(service.revokeUserSession('ptest1234567', 'u-1', 'missing')).rejects.toThrow(
        NotFoundException,
      );

      mockClient.query.mockResolvedValueOnce({ rowCount: 1 });
      const bulk = await service.revokeOtherUserSessions('ptest1234567', 'u-1', 'sess-1', 'others');
      expect(bulk.revokedCount).toBe(1);
    });
  });
});
