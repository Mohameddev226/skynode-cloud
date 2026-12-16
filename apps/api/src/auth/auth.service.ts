import {
  Injectable,
  ConflictException,
  UnauthorizedException,
  NotFoundException,
  BadRequestException,
  Logger,
  Inject,
  Optional,
} from '@nestjs/common';
import * as argon2 from 'argon2';
import { createHash, randomBytes } from 'crypto';
import { PrismaService } from '../prisma/prisma.service';
import { REDIS_CLIENT } from '../redis/redis.module';
import { MailService } from '../mail/mail.service';
import type Redis from 'ioredis';
import {
  GITHUB_MOCK_CODE,
  GithubLoginError,
  MOCK_GITHUB_IDENTITY,
  VerifiedGithubIdentity,
  fetchVerifiedGithubIdentity,
  isReservedGithubMockEmail,
  isRetiredGithubMockEmail,
  resolveGithubOAuthMode,
} from './github-oauth';
import {
  RegisterDto,
  LoginDto,
  ChangePasswordDto,
  UpdateProfileDto,
} from './dto';

// Argon2id configuration — OWASP recommended
const ARGON2_OPTIONS: argon2.Options = {
  type: argon2.argon2id,
  memoryCost: 65536, // 64 MB
  timeCost: 3,
  parallelism: 4,
};

const SESSION_TTL = 7 * 24 * 60 * 60; // 7 days in seconds
const MAX_FAILED_LOGINS = 10;
const LOCKOUT_DURATION_MIN = 30;

const PASSWORD_RESET_PREFIX = 'pwd_reset:';
const PASSWORD_RESET_USER_PREFIX = 'pwd_reset_user:';
const PASSWORD_RESET_TTL_SECONDS = 3600;

/** Redis key for a reset token: a SHA-256 hash, so stored keys cannot be used as tokens. */
export function passwordResetKey(token: string): string {
  return `${PASSWORD_RESET_PREFIX}${createHash('sha256').update(token).digest('hex')}`;
}

const EMAIL_VERIFY_PREFIX = 'email_verify:';
const EMAIL_VERIFY_TTL_SECONDS = 24 * 60 * 60;

/** Redis key for an e-mail verification token (hashed like reset tokens). */
export function emailVerificationKey(token: string): string {
  return `${EMAIL_VERIFY_PREFIX}${createHash('sha256').update(token).digest('hex')}`;
}

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    @Optional() private readonly mailService?: MailService,
  ) {}

  private async safeRedisGet(key: string): Promise<string | null> {
    try {
      const status = (this.redis as unknown as { status?: string }).status;
      if (status && status !== 'ready') return null;
      return await this.redis.get(key);
    } catch (err: any) {
      this.logger.debug(`Redis get skipped (${err?.message}); using DB`);
      return null;
    }
  }

  private async safeRedisSetex(key: string, ttl: number, value: string): Promise<void> {
    try {
      const status = (this.redis as unknown as { status?: string }).status;
      if (status && status !== 'ready') return;
      await this.redis.setex(key, ttl, value);
    } catch (err: any) {
      this.logger.debug(`Redis setex skipped (${err?.message})`);
    }
  }

  private async safeRedisDel(key: string): Promise<void> {
    try {
      const status = (this.redis as unknown as { status?: string }).status;
      if (status && status !== 'ready') return;
      await this.redis.del(key);
    } catch (err: any) {
      this.logger.debug(`Redis del skipped (${err?.message})`);
    }
  }

  /**
   * Register a new platform user.
   */
  async register(dto: RegisterDto) {
    // Check for existing user
    const existing = await this.prisma.platformUser.findUnique({
      where: { email: dto.email.toLowerCase() },
    });
    if (existing) {
      throw new ConflictException('An account with this email already exists');
    }

    const passwordHash = await argon2.hash(dto.password, ARGON2_OPTIONS);

    const user = await this.prisma.platformUser.create({
      data: {
        email: dto.email.toLowerCase(),
        name: dto.fullName,
        passwordHash,
      },
      select: { id: true, email: true, name: true, role: true, createdAt: true },
    });

    await this.sendVerificationEmail(user.id, user.email);

    this.logger.log(`User registered: ${user.email}`);
    return user;
  }

  /**
   * Authenticate user and create session.
   * Returns session token to be stored in HttpOnly cookie.
   */
  async login(dto: LoginDto, ip: string, userAgent: string) {
    const user = await this.prisma.platformUser.findUnique({
      where: { email: dto.email.toLowerCase() },
    });

    if (!user) {
      throw new UnauthorizedException('Invalid email or password');
    }

    // Check account lockout
    if (user.lockedUntil && user.lockedUntil > new Date()) {
      const minutesLeft = Math.ceil(
        (user.lockedUntil.getTime() - Date.now()) / 60000,
      );
      throw new UnauthorizedException(
        `Account is temporarily locked. Try again in ${minutesLeft} minute${minutesLeft > 1 ? 's' : ''}.`,
      );
    }

    // Verify password
    const valid = await argon2.verify(user.passwordHash, dto.password);
    if (!valid) {
      // Increment failed login count
      const failedLogins = user.failedLogins + 1;
      const updateData: Record<string, any> = { failedLogins };

      if (failedLogins >= MAX_FAILED_LOGINS) {
        updateData.lockedUntil = new Date(
          Date.now() + LOCKOUT_DURATION_MIN * 60 * 1000,
        );
        this.logger.warn(`Account locked: ${user.email} (${failedLogins} failed attempts)`);
      }

      await this.prisma.platformUser.update({
        where: { id: user.id },
        data: updateData,
      });

      throw new UnauthorizedException('Invalid email or password');
    }

    // Reset failed login count on success
    await this.prisma.platformUser.update({
      where: { id: user.id },
      data: {
        failedLogins: 0,
        lockedUntil: null,
        lastLoginAt: new Date(),
      },
    });

    // Create session
    const sessionToken = randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + SESSION_TTL * 1000);

    await this.prisma.session.create({
      data: {
        userId: user.id,
        token: sessionToken,
        ipAddress: ip,
        userAgent: userAgent?.slice(0, 500),
        expiresAt,
      },
    });

    // Cache session in Redis for fast lookups (non-fatal if Redis is unavailable)
    await this.safeRedisSetex(
      `session:${sessionToken}`,
      SESSION_TTL,
      JSON.stringify({
        userId: user.id,
        email: user.email,
        role: user.role,
        expiresAt: expiresAt.toISOString(),
      }),
    );

    this.logger.log(`Login: ${user.email} from ${ip}`);

    return {
      token: sessionToken,
      expiresAt,
      user: {
        id: user.id,
        email: user.email,
        fullName: user.name,
        role: user.role,
        avatarUrl: user.avatarUrl,
      },
    };
  }

  /**
   * Destroy a session (logout).
   */
  async logout(sessionToken: string) {
    if (!sessionToken) return;

    await this.safeRedisDel(`session:${sessionToken}`);

    await this.prisma.session.deleteMany({
      where: { token: sessionToken },
    });

    this.logger.debug('Session destroyed');
  }

  /**
   * Validate a session token — called by AuthGuard.
   * Returns user data if valid, null otherwise.
   * Automatically falls back to PostgreSQL if Redis is unreachable.
   */
  async validateSession(token: string) {
    // Check Redis cache first (falls back cleanly on Redis outage)
    const cached = await this.safeRedisGet(`session:${token}`);
    if (cached) {
      try {
        const data = JSON.parse(cached);
        if (new Date(data.expiresAt) > new Date()) {
          if (isRetiredGithubMockEmail(data?.email)) {
            this.logger.warn('Refused a session of the retired GitHub mock account');
            return null;
          }
          return data;
        }
        // Expired — clean up
        await this.safeRedisDel(`session:${token}`);
      } catch {
        // Ignore corrupt cached JSON and re-validate from DB
      }
    }

    // Fallback to DB
    const session = await this.prisma.session.findUnique({
      where: { token },
      include: {
        user: {
          select: { id: true, email: true, role: true, name: true, avatarUrl: true },
        },
      },
    });

    if (!session || session.expiresAt < new Date()) {
      if (session) {
        await this.prisma.session.delete({ where: { id: session.id } }).catch(() => {});
      }
      return null;
    }

    // Refused, not deleted: the session row stays in the database for investigation.
    if (isRetiredGithubMockEmail(session.user?.email)) {
      this.logger.warn('Refused a session of the retired GitHub mock account');
      return null;
    }

    // Re-cache in Redis
    const sessionData = {
      userId: session.user.id,
      email: session.user.email,
      role: session.user.role,
      expiresAt: session.expiresAt.toISOString(),
    };
    const ttl = Math.floor((session.expiresAt.getTime() - Date.now()) / 1000);
    if (ttl > 0) {
      await this.safeRedisSetex(`session:${token}`, ttl, JSON.stringify(sessionData));
    }

    return sessionData;
  }

  /**
   * Get current user profile.
   */
  async getProfile(userId: string) {
    const user = await this.prisma.platformUser.findUnique({
      where: { id: userId },
      select: {
        id: true,
        email: true,
        name: true,
        role: true,
        avatarUrl: true,
        emailVerified: true,
        mfaEnabled: true,
        lastLoginAt: true,
        createdAt: true,
      },
    });

    if (!user) throw new NotFoundException('User not found');

    return {
      id: user.id,
      email: user.email,
      fullName: user.name,
      role: user.role,
      avatarUrl: user.avatarUrl,
      emailVerified: user.emailVerified,
      mfaEnabled: user.mfaEnabled,
      lastLoginAt: user.lastLoginAt,
      createdAt: user.createdAt,
    };
  }

  /**
   * Update user profile.
   */
  async updateProfile(userId: string, dto: UpdateProfileDto) {
    const data: Record<string, any> = {};
    if (dto.fullName !== undefined) data.name = dto.fullName;
    if (dto.avatarUrl !== undefined) data.avatarUrl = dto.avatarUrl;

    if (Object.keys(data).length === 0) {
      throw new BadRequestException('No fields to update');
    }

    const user = await this.prisma.platformUser.update({
      where: { id: userId },
      data,
      select: { id: true, email: true, name: true, role: true, avatarUrl: true },
    });

    return {
      id: user.id,
      email: user.email,
      fullName: user.name,
      role: user.role,
      avatarUrl: user.avatarUrl,
    };
  }

  /**
   * Change password.
   */
  async changePassword(userId: string, dto: ChangePasswordDto) {
    const user = await this.prisma.platformUser.findUnique({
      where: { id: userId },
    });

    if (!user) throw new NotFoundException('User not found');

    const valid = await argon2.verify(user.passwordHash, dto.currentPassword);
    if (!valid) {
      throw new UnauthorizedException('Current password is incorrect');
    }

    const newHash = await argon2.hash(dto.newPassword, ARGON2_OPTIONS);

    await this.prisma.platformUser.update({
      where: { id: userId },
      data: { passwordHash: newHash },
    });

    // Invalidate all sessions except current (force re-login on other devices)
    // Note: caller should pass the current session token to exclude
    this.logger.log(`Password changed: ${user.email}`);

    return { message: 'Password changed successfully' };
  }

  /**
   * List active sessions for a user.
   */
  async listSessions(userId: string) {
    const sessions = await this.prisma.session.findMany({
      where: { userId, expiresAt: { gt: new Date() } },
      select: {
        id: true,
        ipAddress: true,
        userAgent: true,
        createdAt: true,
        expiresAt: true,
      },
      orderBy: { createdAt: 'desc' },
    });

    return sessions;
  }

  /**
   * Revoke a specific session.
   */
  async revokeSession(userId: string, sessionId: string) {
    const session = await this.prisma.session.findFirst({
      where: { id: sessionId, userId },
    });

    if (!session) throw new NotFoundException('Session not found');

    await this.safeRedisDel(`session:${session.token}`);
    await this.prisma.session.delete({ where: { id: sessionId } });

    return { message: 'Session revoked' };
  }

  /**
   * Request password reset token via email.
   */
  async forgotPassword(email: string) {
    const user = await this.prisma.platformUser.findUnique({
      where: { email: email.toLowerCase() },
    });

    // Mitigate account enumeration: return success even if user not found
    if (!user) {
      return { message: 'If the email exists, a password reset link has been sent' };
    }

    // Only a hash of the token is stored, and only the newest link per user works.
    const resetToken = randomBytes(32).toString('hex');
    const resetKey = passwordResetKey(resetToken);
    const userKey = `${PASSWORD_RESET_USER_PREFIX}${user.id}`;
    const previousKey = await this.redis.get(userKey);
    const tx = this.redis.multi();
    if (previousKey?.startsWith(PASSWORD_RESET_PREFIX)) tx.del(previousKey);
    tx.setex(resetKey, PASSWORD_RESET_TTL_SECONDS, user.id);
    tx.setex(userKey, PASSWORD_RESET_TTL_SECONDS, resetKey);
    await tx.exec();

    if (this.mailService) {
      this.mailService.sendPasswordResetEmail(user.email, resetToken).catch((err) => {
        this.logger.warn(`Failed to send password reset email: ${err.message}`);
      });
    }

    this.logger.log(`Password reset requested for: ${user.email}`);
    return { message: 'If the email exists, a password reset link has been sent' };
  }

  /**
   * Reset password using token.
   */
  /** Creates a single-use, 24-hour verification token and e-mails the link (not awaited). */
  private async sendVerificationEmail(userId: string, email: string): Promise<void> {
    if (!this.mailService) return;
    const verifyToken = randomBytes(32).toString('hex');
    await this.safeRedisSetex(emailVerificationKey(verifyToken), EMAIL_VERIFY_TTL_SECONDS, userId);
    this.mailService.sendVerificationEmail(email, verifyToken).catch((err) => {
      this.logger.warn(`Failed to send verification email: ${err.message}`);
    });
  }

  /** Confirms the e-mail address of the account the token was issued for. Single use. */
  async verifyEmail(token: string) {
    const invalid = () => new BadRequestException('Invalid or expired verification link');
    if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) throw invalid();

    const key = emailVerificationKey(token);
    const results = await this.redis.multi().get(key).del(key).exec();
    const userId = results?.[0]?.[1];
    if (typeof userId !== 'string' || userId.length === 0) throw invalid();

    const updated = await this.prisma.platformUser.updateMany({
      where: { id: userId },
      data: { emailVerified: true },
    });
    if (updated.count === 0) throw invalid();

    this.logger.log(`Email verified for user ID: ${userId}`);
    return { message: 'Email address verified' };
  }

  /** Sends a new verification link to the signed-in user, unless the address is verified. */
  async resendVerificationEmail(userId: string) {
    const user = await this.prisma.platformUser.findUnique({
      where: { id: userId },
      select: { id: true, email: true, emailVerified: true },
    });
    if (!user) throw new UnauthorizedException('Session is no longer valid');
    if (user.emailVerified) return { message: 'Email address is already verified' };
    await this.sendVerificationEmail(user.id, user.email);
    return { message: 'Verification email sent' };
  }

  async resetPassword(token: string, newPassword: string) {
    const invalid = () => new BadRequestException('Invalid or expired password reset token');
    if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) throw invalid();

    // Single use: read and delete the token atomically, before anything else happens.
    const resetKey = passwordResetKey(token);
    const results = await this.redis.multi().get(resetKey).del(resetKey).exec();
    const userId = results?.[0]?.[1];
    if (typeof userId !== 'string' || userId.length === 0) throw invalid();

    const userKey = `${PASSWORD_RESET_USER_PREFIX}${userId}`;
    if ((await this.redis.get(userKey)) === resetKey) await this.redis.del(userKey);

    const passwordHash = await argon2.hash(newPassword, ARGON2_OPTIONS);

    await this.prisma.platformUser.update({
      where: { id: userId },
      data: { passwordHash, failedLogins: 0, lockedUntil: null },
    });

    // Whoever knew the old password (or held a session) is signed out everywhere.
    const sessions = await this.prisma.session.findMany({ where: { userId }, select: { token: true } });
    for (const s of sessions) await this.safeRedisDel(`session:${s.token}`);
    await this.prisma.session.deleteMany({ where: { userId } });

    this.logger.log(`Password reset completed for user ID: ${userId}; ${sessions.length} session(s) revoked`);

    return { message: 'Password reset successfully' };
  }

  /**
   * Completes "Continue with GitHub" and opens a platform session.
   *
   * The mode comes from configuration only (see github-oauth.ts), never from the
   * code: with real credentials every code is exchanged with GitHub, and the
   * local mock exists only in an explicitly configured local development setup.
   * Only GitHub's verified primary email is trusted.
   *
   * An existing account is signed in only when its email is already verified on
   * SkyNode. Otherwise someone could register a victim's email with a password of
   * their own and keep access after the victim first signs in with GitHub.
   */
  async handleGitHubCallback(code: string, ip: string, userAgent: string) {
    const env = process.env;
    const mode = resolveGithubOAuthMode(env);

    let identity: VerifiedGithubIdentity;
    if (mode === 'real') {
      // Codes of the retired mock flow ("mock_…") are refused before GitHub is contacted
      // (hotfix 855565a): with real credentials they can only be forgeries.
      if (typeof code !== 'string' || /^\s*mock_/i.test(code)) {
        throw new GithubLoginError('state', 'mock authorization code refused (GitHub sign-in is in real mode)');
      }
      identity = await fetchVerifiedGithubIdentity({
        clientId: (env.GITHUB_CLIENT_ID ?? '').trim(),
        clientSecret: (env.GITHUB_CLIENT_SECRET ?? '').trim(),
        code,
      });
      if (isReservedGithubMockEmail(identity.email)) {
        throw new GithubLoginError(
          'blocked_identity',
          `GitHub user ${identity.login} maps to a reserved mock account`,
        );
      }
    } else if (mode === 'mock') {
      if (code !== GITHUB_MOCK_CODE) {
        throw new GithubLoginError('state', 'unexpected code in local mock mode');
      }
      this.logger.warn('GitHub sign-in MOCK used — local development only');
      identity = MOCK_GITHUB_IDENTITY;
    } else {
      throw new GithubLoginError('not_configured', 'GitHub sign-in is not configured');
    }

    const email = identity.email;
    let user = await this.prisma.platformUser.findUnique({ where: { email } });
    let created = false;

    if (!user) {
      // Create user with a secure randomized password
      const randomPassword = randomBytes(24).toString('hex');
      const passwordHash = await argon2.hash(randomPassword, ARGON2_OPTIONS);

      const userCount = await this.prisma.platformUser.count();
      const role = userCount === 0 ? 'ADMIN' : 'MEMBER';

      try {
        user = await this.prisma.platformUser.create({
          data: {
            email,
            name: identity.name || 'GitHub User',
            passwordHash,
            avatarUrl: identity.avatarUrl,
            role,
            emailVerified: true,
          },
        });
        created = true;
        this.logger.log(`New user registered via GitHub: ${user.email}`);
      } catch (err: any) {
        if (err?.code !== 'P2002') throw err;
        // Created concurrently (e.g. a double-submitted callback): treat as existing.
        user = await this.prisma.platformUser.findUnique({ where: { email } });
        if (!user) throw err;
      }
    }

    if (!created) {
      if (!user.emailVerified) {
        this.logger.warn(
          `GitHub sign-in refused for ${user.email}: the existing account's email is not verified`,
        );
        throw new GithubLoginError(
          'account_exists_unverified',
          'existing account with an unverified email',
        );
      }
      const updateData: Record<string, unknown> = {
        lastLoginAt: new Date(),
        failedLogins: 0,
        lockedUntil: null,
      };
      if (!user.avatarUrl && identity.avatarUrl) updateData.avatarUrl = identity.avatarUrl;
      if (!user.name && identity.name) updateData.name = identity.name;

      user = await this.prisma.platformUser.update({
        where: { id: user.id },
        data: updateData,
      });
      this.logger.log(`User logged in via GitHub: ${user.email}`);
    }

    // 4. Create session
    const sessionToken = randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + SESSION_TTL * 1000);

    await this.prisma.session.create({
      data: {
        userId: user.id,
        token: sessionToken,
        ipAddress: ip,
        userAgent: userAgent?.slice(0, 500),
        expiresAt,
      },
    });

    await this.safeRedisSetex(
      `session:${sessionToken}`,
      SESSION_TTL,
      JSON.stringify({
        userId: user.id,
        email: user.email,
        role: user.role,
        expiresAt: expiresAt.toISOString(),
      }),
    );

    return {
      token: sessionToken,
      expiresAt,
      user: {
        id: user.id,
        email: user.email,
        fullName: user.name,
        role: user.role,
        avatarUrl: user.avatarUrl,
      },
    };
  }
}
