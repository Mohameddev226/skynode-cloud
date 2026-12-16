import { Test, TestingModule } from '@nestjs/testing';
import { AuthService, passwordResetKey } from './auth.service';
import { PrismaService } from '../prisma/prisma.service';
import { REDIS_CLIENT } from '../redis/redis.module';
import { MailService } from '../mail/mail.service';
import { ConflictException, UnauthorizedException, BadRequestException } from '@nestjs/common';
import * as argon2 from 'argon2';

describe('AuthService', () => {
  let service: AuthService;

  const mockPrisma = {
    platformUser: {
      findUnique: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
    },
    session: {
      create: jest.fn(),
      findUnique: jest.fn(),
      findFirst: jest.fn(),
      findMany: jest.fn(),
      delete: jest.fn(),
      deleteMany: jest.fn(),
    },
  };

  // Chainable MULTI: records queued commands; exec() returns what the test sets.
  const mockMulti = {
    get: jest.fn().mockReturnThis(),
    del: jest.fn().mockReturnThis(),
    setex: jest.fn().mockReturnThis(),
    exec: jest.fn(),
  };
  const mockRedis = {
    get: jest.fn(),
    setex: jest.fn(),
    del: jest.fn(),
    multi: jest.fn(() => mockMulti),
  };

  const mockMail = {
    sendVerificationEmail: jest.fn().mockResolvedValue(undefined),
    sendPasswordResetEmail: jest.fn().mockResolvedValue(undefined),
  };

  beforeEach(async () => {
    jest.clearAllMocks();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AuthService,
        { provide: PrismaService, useValue: mockPrisma },
        { provide: REDIS_CLIENT, useValue: mockRedis },
        { provide: MailService, useValue: mockMail },
      ],
    }).compile();

    service = module.get<AuthService>(AuthService);
  });

  describe('register', () => {
    it('should throw ConflictException if user already exists', async () => {
      mockPrisma.platformUser.findUnique.mockResolvedValue({ id: '1', email: 'test@skynode.cloud' });

      await expect(
        service.register({
          fullName: 'Test User',
          email: 'test@skynode.cloud',
          password: 'Password123!',
        }),
      ).rejects.toThrow(ConflictException);
    });

    it('should hash password and create platform user', async () => {
      mockPrisma.platformUser.findUnique.mockResolvedValue(null);
      mockPrisma.platformUser.create.mockResolvedValue({
        id: 'user-uuid',
        email: 'test@skynode.cloud',
        name: 'Test User',
        role: 'MEMBER',
        createdAt: new Date(),
      });

      const res = await service.register({
        fullName: 'Test User',
        email: 'test@skynode.cloud',
        password: 'Password123!',
      });

      expect(res.id).toBe('user-uuid');
      expect(mockPrisma.platformUser.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            email: 'test@skynode.cloud',
            name: 'Test User',
          }),
        }),
      );
    });
  });

  describe('login', () => {
    it('should reject invalid credentials if user not found', async () => {
      mockPrisma.platformUser.findUnique.mockResolvedValue(null);

      await expect(
        service.login({ email: 'unknown@skynode.cloud', password: 'password' }, '127.0.0.1', 'jest'),
      ).rejects.toThrow(UnauthorizedException);
    });

    it('should reject if account is locked', async () => {
      mockPrisma.platformUser.findUnique.mockResolvedValue({
        id: '1',
        email: 'locked@skynode.cloud',
        lockedUntil: new Date(Date.now() + 600000),
      });

      await expect(
        service.login({ email: 'locked@skynode.cloud', password: 'password' }, '127.0.0.1', 'jest'),
      ).rejects.toThrow(UnauthorizedException);
    });

    it('should create session and cache in redis on valid login', async () => {
      const password = 'CorrectPassword123!';
      const passwordHash = await argon2.hash(password);

      mockPrisma.platformUser.findUnique.mockResolvedValue({
        id: 'user-1',
        email: 'user@skynode.cloud',
        name: 'User One',
        passwordHash,
        role: 'OWNER',
        failedLogins: 0,
        lockedUntil: null,
      });

      mockPrisma.platformUser.update.mockResolvedValue({});
      mockPrisma.session.create.mockResolvedValue({});
      mockRedis.setex.mockResolvedValue('OK');

      const result = await service.login(
        { email: 'user@skynode.cloud', password },
        '127.0.0.1',
        'jest-agent',
      );

      expect(result.token).toBeDefined();
      expect(result.user.email).toBe('user@skynode.cloud');
      expect(mockRedis.setex).toHaveBeenCalled();
    });
  });

  describe('validateSession', () => {
    it('should return session from Redis cache if available and not expired', async () => {
      const future = new Date(Date.now() + 100000).toISOString();
      mockRedis.get.mockResolvedValue(
        JSON.stringify({ userId: 'u1', email: 'u1@test.com', role: 'ADMIN', expiresAt: future }),
      );

      const session = await service.validateSession('token-123');
      expect(session).toEqual({
        userId: 'u1',
        email: 'u1@test.com',
        role: 'ADMIN',
        expiresAt: future,
      });
      expect(mockPrisma.session.findUnique).not.toHaveBeenCalled();
    });

    it('should fall back gracefully to PostgreSQL session when Redis throws ECONNREFUSED', async () => {
      mockRedis.get.mockRejectedValueOnce(new Error('Connection is closed.'));
      mockRedis.setex.mockRejectedValueOnce(new Error('Connection is closed.'));
      mockPrisma.session.findUnique.mockResolvedValue({
        id: 'sess-db',
        token: 'tok-fallback',
        expiresAt: new Date(Date.now() + 3600 * 1000),
        user: { id: 'u1', email: 'test@skynode.cloud', role: 'OWNER', name: 'Test', avatarUrl: null },
      });

      const session = await service.validateSession('tok-fallback');
      expect(session?.userId).toBe('u1');
      expect(mockPrisma.session.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({ where: { token: 'tok-fallback' } }),
      );
    });
  });

  describe('forgotPassword', () => {
    const user = { id: 'u1', email: 'test@skynode.cloud' };

    it('emails a link but stores only a SHA-256 hash of the token (C3)', async () => {
      mockPrisma.platformUser.findUnique.mockResolvedValue(user);
      mockRedis.get.mockResolvedValue(null);
      mockMulti.exec.mockResolvedValue([]);

      const res = await service.forgotPassword('Test@Skynode.cloud');
      expect(res).toEqual({ message: 'If the email exists, a password reset link has been sent' });

      const token = mockMail.sendPasswordResetEmail.mock.calls[0][1] as string;
      expect(token).toMatch(/^[a-f0-9]{64}$/);
      expect(mockMulti.setex).toHaveBeenCalledWith(passwordResetKey(token), 3600, 'u1');
      expect(mockMulti.setex).toHaveBeenCalledWith('pwd_reset_user:u1', 3600, passwordResetKey(token));
      const allArgs = JSON.stringify([...mockMulti.setex.mock.calls, ...mockRedis.setex.mock.calls]);
      expect(allArgs).not.toContain(token);
      expect(JSON.stringify(res)).not.toContain(token);
    });

    it('a new request invalidates the previous link (only one active token per user)', async () => {
      mockPrisma.platformUser.findUnique.mockResolvedValue(user);
      const previous = passwordResetKey('a'.repeat(64));
      mockRedis.get.mockResolvedValue(previous);
      mockMulti.exec.mockResolvedValue([]);

      await service.forgotPassword('test@skynode.cloud');
      expect(mockRedis.get).toHaveBeenCalledWith('pwd_reset_user:u1');
      expect(mockMulti.del).toHaveBeenCalledWith(previous);
    });

    it('unknown email: same message, nothing stored, nothing sent', async () => {
      mockPrisma.platformUser.findUnique.mockResolvedValue(null);

      const res = await service.forgotPassword('unknown@skynode.cloud');
      expect(res).toEqual({ message: 'If the email exists, a password reset link has been sent' });
      expect(mockRedis.multi).not.toHaveBeenCalled();
      expect(mockMail.sendPasswordResetEmail).not.toHaveBeenCalled();
    });
  });

  describe('resetPassword', () => {
    const token = 'b'.repeat(64);

    it.each(['bad-token', '', 'B'.repeat(64), 'b'.repeat(63), `pwd_reset:${'b'.repeat(64)}`])(
      'rejects a malformed token %p without touching Redis',
      async (bad) => {
        await expect(service.resetPassword(bad, 'NewPassword123!')).rejects.toThrow(BadRequestException);
        expect(mockRedis.multi).not.toHaveBeenCalled();
        expect(mockPrisma.platformUser.update).not.toHaveBeenCalled();
      },
    );

    it('rejects an unknown, expired or already used token', async () => {
      mockMulti.exec.mockResolvedValue([[null, null], [null, 0]]);

      await expect(service.resetPassword(token, 'NewPassword123!')).rejects.toThrow(BadRequestException);
      expect(mockMulti.get).toHaveBeenCalledWith(passwordResetKey(token));
      expect(mockPrisma.platformUser.update).not.toHaveBeenCalled();
    });

    it('consumes the token atomically, sets the password, clears lockout and revokes every session', async () => {
      mockMulti.exec.mockResolvedValue([[null, 'u1'], [null, 1]]);
      mockRedis.get.mockResolvedValue(passwordResetKey(token));
      mockPrisma.platformUser.update.mockResolvedValue({ id: 'u1' });
      mockPrisma.session.findMany.mockResolvedValue([{ token: 's1' }, { token: 's2' }]);
      mockPrisma.session.deleteMany.mockResolvedValue({ count: 2 });

      const res = await service.resetPassword(token, 'NewPassword123!');
      expect(res.message).toBe('Password reset successfully');

      expect(mockMulti.get).toHaveBeenCalledWith(passwordResetKey(token));
      expect(mockMulti.del).toHaveBeenCalledWith(passwordResetKey(token));
      expect(mockRedis.del).toHaveBeenCalledWith('pwd_reset_user:u1');
      const update = mockPrisma.platformUser.update.mock.calls[0][0];
      expect(update.where).toEqual({ id: 'u1' });
      expect(update.data).toMatchObject({ failedLogins: 0, lockedUntil: null });
      expect(await argon2.verify(update.data.passwordHash, 'NewPassword123!')).toBe(true);
      expect(mockRedis.del).toHaveBeenCalledWith('session:s1');
      expect(mockRedis.del).toHaveBeenCalledWith('session:s2');
      expect(mockPrisma.session.deleteMany).toHaveBeenCalledWith({ where: { userId: 'u1' } });
    });
  });
});
