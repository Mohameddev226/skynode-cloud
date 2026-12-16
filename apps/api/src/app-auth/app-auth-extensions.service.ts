import {
  Injectable,
  BadRequestException,
  UnauthorizedException,
  ForbiddenException,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PoolClient } from 'pg';
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'crypto';
import {
  AppAuthService,
  AppUser,
  MfaChallengeResponse,
  SessionMeta,
  TokenPair,
} from './app-auth.service';
import { MailService } from '../mail/mail.service';
import { encrypt, decrypt } from '../common/utils/crypto.util';
import {
  assertOAuthProvider,
  buildOAuthAuthorizeUrl,
  exchangeOAuthCodeForProfile,
  OAUTH_PROVIDER_REGISTRY,
  SupportedOAuthProvider,
} from './utils/oauth.util';
import {
  buildOtpAuthUri,
  generateBackupCodes,
  generateTotpSecret,
  verifyTotpCode,
} from './utils/totp.util';
import type {
  AppMagicLinkRequestDto,
  AppMagicLinkVerifyDto,
  UpdateAuthProviderDto,
} from './dto/app-auth.dto';
import { devAuthTokensExposedByConfig } from '../common/utils/dev-mode.util';

export interface AuthProviderSummary {
  provider: string;
  label: string;
  category: 'core' | 'passwordless' | 'oauth';
  enabled: boolean;
  configured: boolean;
  client_id: string | null;
  has_client_secret: boolean;
  scopes: string[];
  redirect_url: string | null;
  callback_url: string | null;
  updated_at: Date | null;
}

export interface ActiveSessionSummary {
  id: string;
  user_id: string;
  user_email?: string;
  user_name?: string | null;
  active_tenant_id: string | null;
  active_tenant_slug?: string | null;
  user_agent: string | null;
  ip: string | null;
  created_at: Date;
  updated_at: Date;
  refresh_token_expires_at: Date;
  is_current?: boolean;
}

export interface MfaStatusSummary {
  enabled: boolean;
  verified_at: Date | null;
  remaining_backup_codes: number;
}

const CONFIGURABLE_PROVIDERS = new Set(['magic_link', 'google', 'github', 'discord']);
const MAGIC_LINK_TTL_MS = 15 * 60 * 1000;
const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
const MAX_OTP_ATTEMPTS = 5;

@Injectable()
export class AppAuthExtensionsService {
  constructor(
    private readonly appAuthService: AppAuthService,
    private readonly config: ConfigService,
    @Optional() private readonly mailService?: MailService,
  ) {}

  private sha256(raw: string): string {
    return createHash('sha256').update(raw).digest('hex');
  }

  private safeEqualHex(a: string, b: string): boolean {
    if (a.length !== b.length) return false;
    return timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
  }

  private getPublicApiBaseUrl(): string {
    const appUrl = this.config.get<string>('APP_URL');
    if (appUrl) return appUrl.replace(/\/+$/, '');
    const port = this.config.get<string>('APP_PORT', '4000');
    return `http://localhost:${port}`;
  }

  private validateRedirectUrl(
    redirectTo?: string,
    providerAllowedUrl?: string | null,
  ): string | null {
    if (!redirectTo) return null;
    const trimmed = redirectTo.trim();
    if (!trimmed) return null;

    // Allow relative paths (block protocol-relative //evil.com)
    if (trimmed.startsWith('/') && !trimmed.startsWith('//')) {
      return trimmed;
    }

    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new BadRequestException('Invalid redirect_to URL');
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new BadRequestException('redirect_to must use http or https protocol');
    }

    if (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1') {
      return parsed.toString();
    }

    const allowedOrigins = new Set<string>();
    const corsOrigins = this.config.get<string>('CORS_ORIGINS', '');
    for (const o of corsOrigins.split(',')) {
      const cleaned = o.trim();
      if (cleaned) {
        try {
          allowedOrigins.add(new URL(cleaned).origin);
        } catch {
          // ignore invalid origin
        }
      }
    }

    const dashUrl = this.config.get<string>('DASHBOARD_URL');
    if (dashUrl) {
      try {
        allowedOrigins.add(new URL(dashUrl).origin);
      } catch {
        // ignore
      }
    }

    if (providerAllowedUrl) {
      try {
        allowedOrigins.add(new URL(providerAllowedUrl).origin);
      } catch {
        // ignore
      }
    }

    if (!allowedOrigins.has(parsed.origin)) {
      throw new BadRequestException(
        `redirect_to origin "${parsed.origin}" is not in allowed provider redirect URLs or CORS origins`,
      );
    }

    return parsed.toString();
  }

  private async isUserMfaEnabled(client: PoolClient, userId: string): Promise<boolean> {
    const res = await client.query<{ enabled: boolean }>(
      'SELECT enabled FROM auth.user_mfa WHERE user_id = $1 LIMIT 1',
      [userId],
    );
    return Boolean(res.rows[0]?.enabled);
  }

  // ── 6A. Magic Link & Email OTP Passwordless Auth ─────────────────────────

  async sendMagicLink(
    projectIdentifier: string,
    dto: AppMagicLinkRequestDto,
  ): Promise<{ message: string; magic_token?: string; otp_code?: string }> {
    return this.appAuthService.withProjectClient(projectIdentifier, async (client, projectRef) => {
      await this.appAuthService.ensureSchema(client, projectRef);

      const providerRes = await client.query<{ enabled: boolean; redirect_url: string | null }>(
        `SELECT enabled, redirect_url FROM auth.auth_providers WHERE provider = 'magic_link'`,
      );
      const providerRow = providerRes.rows[0];
      if (providerRow && providerRow.enabled === false) {
        throw new ForbiddenException('Magic Link sign-in is disabled for this project');
      }

      const normalizedEmail = dto.email.trim().toLowerCase();
      const safeRedirect = this.validateRedirectUrl(dto.redirect_to, providerRow?.redirect_url);

      if (dto.create_user === false) {
        const existingUser = await client.query(
          'SELECT id FROM auth.users WHERE LOWER(email) = $1 LIMIT 1',
          [normalizedEmail],
        );
        if (!existingUser.rows[0]) {
          return { message: 'If an account matches this email, a magic sign-in link has been sent.' };
        }
      }

      const rawToken = randomBytes(32).toString('base64url');
      const otpCode = randomInt(100000, 1000000).toString();
      const tokenHash = this.sha256(rawToken);
      const otpHash = this.sha256(otpCode);
      const expiresAt = new Date(Date.now() + MAGIC_LINK_TTL_MS);

      await client.query(
        `INSERT INTO auth.magic_links (email, token_hash, otp_hash, redirect_to, tenant_id, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [normalizedEmail, tokenHash, otpHash, safeRedirect, dto.tenant_id ?? null, expiresAt],
      );

      const dashUrl = this.config.get<string>('DASHBOARD_URL', 'http://localhost:3000').replace(/\/+$/, '');
      const targetBase = safeRedirect || `${dashUrl}/auth/magic-link`;
      const sep = targetBase.includes('?') ? '&' : '?';
      const magicUrl = `${targetBase}${sep}token=${encodeURIComponent(rawToken)}&type=magiclink`;

      void this.mailService?.sendMagicLinkEmail(normalizedEmail, magicUrl, otpCode).catch(() => {});

      // Development only: see devAuthTokensExposed (never with an unset NODE_ENV).
      if (devAuthTokensExposedByConfig(this.config)) {
        return {
          message: 'Magic sign-in link and one-time code sent.',
          magic_token: rawToken,
          otp_code: otpCode,
        };
      }

      return { message: 'Magic sign-in link and one-time code sent.' };
    });
  }

  async verifyMagicLink(
    projectIdentifier: string,
    dto: AppMagicLinkVerifyDto,
    sessionMeta?: SessionMeta,
  ): Promise<TokenPair | MfaChallengeResponse> {
    if (!dto.token && !(dto.email && dto.otp)) {
      throw new BadRequestException('Provide either a magic link token or both email and otp code');
    }

    return this.appAuthService.withProjectClient(projectIdentifier, async (client, projectRef) => {
      await this.appAuthService.ensureSchema(client, projectRef);

      let matchedRow: { id: string; email: string; tenant_id: string | null } | undefined;

      if (dto.token) {
        const tokenHash = this.sha256(dto.token.trim());
        const res = await client.query<{ id: string; email: string; tenant_id: string | null }>(
          `UPDATE auth.magic_links
           SET consumed_at = NOW()
           WHERE token_hash = $1
             AND consumed_at IS NULL
             AND expires_at > NOW()
           RETURNING id, email, tenant_id`,
          [tokenHash],
        );
        matchedRow = res.rows[0];
        if (!matchedRow) {
          throw new UnauthorizedException('Invalid or expired magic link token');
        }
      } else {
        const normalizedEmail = dto.email!.trim().toLowerCase();
        const candidateRes = await client.query<{
          id: string;
          email: string;
          otp_hash: string;
          tenant_id: string | null;
          attempts: number;
        }>(
          `SELECT id, email, otp_hash, tenant_id, attempts
           FROM auth.magic_links
           WHERE LOWER(email) = $1
             AND consumed_at IS NULL
             AND expires_at > NOW()
           ORDER BY created_at DESC
           LIMIT 1`,
          [normalizedEmail],
        );
        const candidate = candidateRes.rows[0];
        if (!candidate || candidate.attempts >= MAX_OTP_ATTEMPTS) {
          throw new UnauthorizedException('Invalid or expired one-time code');
        }

        const providedHash = this.sha256(dto.otp!.trim());
        if (!this.safeEqualHex(providedHash, candidate.otp_hash)) {
          await client.query(
            'UPDATE auth.magic_links SET attempts = attempts + 1 WHERE id = $1',
            [candidate.id],
          );
          throw new UnauthorizedException('Invalid or expired one-time code');
        }

        const consumedRes = await client.query<{
          id: string;
          email: string;
          tenant_id: string | null;
        }>(
          `UPDATE auth.magic_links
           SET consumed_at = NOW()
           WHERE id = $1 AND consumed_at IS NULL
           RETURNING id, email, tenant_id`,
          [candidate.id],
        );
        matchedRow = consumedRes.rows[0];
        if (!matchedRow) {
          throw new UnauthorizedException('One-time code already used');
        }
      }

      const email = matchedRow.email.trim().toLowerCase();
      let userRes = await client.query<AppUser>(
        `UPDATE auth.users
         SET email_confirmed_at = COALESCE(email_confirmed_at, NOW()), updated_at = NOW()
         WHERE LOWER(email) = $1
         RETURNING id, email, full_name, email_confirmed_at, created_at, updated_at, last_sign_in_at, is_banned`,
        [email],
      );

      let user = userRes.rows[0];
      if (!user) {
        const placeholderPass = `!passwordless:${randomBytes(24).toString('hex')}`;
        userRes = await client.query<AppUser>(
          `INSERT INTO auth.users (email, encrypted_password, email_confirmed_at)
           VALUES ($1, $2, NOW())
           RETURNING id, email, full_name, email_confirmed_at, created_at, updated_at, last_sign_in_at, is_banned`,
          [email, placeholderPass],
        );
        user = userRes.rows[0]!;
      }

      if (user.is_banned) {
        throw new UnauthorizedException('Account suspended');
      }

      if (await this.isUserMfaEnabled(client, user.id)) {
        return {
          mfa_required: true,
          mfa_token: this.appAuthService.signMfaChallengeToken(user.id, projectRef),
          expires_in: 300,
          factors: ['totp'],
        };
      }

      return this.appAuthService.issueSessionForUser(
        client,
        projectRef,
        user,
        dto.tenant_id ?? matchedRow.tenant_id ?? undefined,
        sessionMeta,
      );
    });
  }

  // ── 6B. Per-Project OAuth & Auth Provider Configuration ──────────────────

  async listPublicProviders(
    projectIdentifier: string,
  ): Promise<{ providers: Array<{ provider: string; label: string; category: string; enabled: boolean }> }> {
    return this.appAuthService.withProjectClient(projectIdentifier, async (client, projectRef) => {
      await this.appAuthService.ensureSchema(client, projectRef);
      const res = await client.query<{
        provider: string;
        enabled: boolean;
        client_id: string | null;
        client_secret_enc: string | null;
      }>('SELECT provider, enabled, client_id, client_secret_enc FROM auth.auth_providers');

      const map = new Map(res.rows.map((r) => [r.provider, r]));
      const magicRow = map.get('magic_link');

      const providers = [
        {
          provider: 'email_password',
          label: 'Email / Password',
          category: 'core',
          enabled: true,
        },
        {
          provider: 'magic_link',
          label: 'Magic Link / Email OTP',
          category: 'passwordless',
          enabled: magicRow ? magicRow.enabled : true,
        },
        ...(['google', 'github', 'discord'] as const).map((id) => {
          const row = map.get(id);
          return {
            provider: id,
            label: OAUTH_PROVIDER_REGISTRY[id].label,
            category: 'oauth',
            enabled: Boolean(row?.enabled && row?.client_id && row?.client_secret_enc),
          };
        }),
      ];

      return { providers };
    });
  }

  async listAdminProviders(
    projectIdentifier: string,
    ownerId: string,
  ): Promise<AuthProviderSummary[]> {
    await this.appAuthService.resolveProjectForOwner(projectIdentifier, ownerId);

    return this.appAuthService.withProjectClient(projectIdentifier, async (client, projectRef) => {
      await this.appAuthService.ensureSchema(client, projectRef);
      const res = await client.query<{
        provider: string;
        enabled: boolean;
        client_id: string | null;
        client_secret_enc: string | null;
        scopes: string[] | null;
        redirect_url: string | null;
        updated_at: Date;
      }>(
        `SELECT provider, enabled, client_id, client_secret_enc, scopes, redirect_url, updated_at
         FROM auth.auth_providers`,
      );

      const byName = new Map(res.rows.map((r) => [r.provider, r]));
      const apiBase = this.getPublicApiBaseUrl();

      const magic = byName.get('magic_link');
      const items: AuthProviderSummary[] = [
        {
          provider: 'email_password',
          label: 'Email / Password',
          category: 'core',
          enabled: true,
          configured: true,
          client_id: null,
          has_client_secret: false,
          scopes: [],
          redirect_url: null,
          callback_url: null,
          updated_at: null,
        },
        {
          provider: 'magic_link',
          label: 'Magic Link / Email OTP',
          category: 'passwordless',
          enabled: magic ? magic.enabled : true,
          configured: true,
          client_id: null,
          has_client_secret: false,
          scopes: [],
          redirect_url: magic?.redirect_url ?? null,
          callback_url: `${apiBase}/api/v1/projects/${projectRef}/auth/magic-link/verify`,
          updated_at: magic?.updated_at ?? null,
        },
      ];

      for (const id of ['google', 'github', 'discord'] as const) {
        const row = byName.get(id);
        const spec = OAUTH_PROVIDER_REGISTRY[id];
        items.push({
          provider: id,
          label: spec.label,
          category: 'oauth',
          enabled: Boolean(row?.enabled),
          configured: Boolean(row?.client_id && row?.client_secret_enc),
          client_id: row?.client_id ?? null,
          has_client_secret: Boolean(row?.client_secret_enc),
          scopes: row?.scopes && row.scopes.length > 0 ? row.scopes : spec.defaultScopes,
          redirect_url: row?.redirect_url ?? null,
          callback_url: `${apiBase}/api/v1/projects/${projectRef}/auth/oauth/${id}/callback`,
          updated_at: row?.updated_at ?? null,
        });
      }

      return items;
    });
  }

  async upsertProvider(
    projectIdentifier: string,
    ownerId: string,
    provider: string,
    dto: UpdateAuthProviderDto,
  ): Promise<AuthProviderSummary> {
    if (!CONFIGURABLE_PROVIDERS.has(provider)) {
      throw new BadRequestException(
        `Provider "${provider}" is not configurable. Supported: magic_link, google, github, discord`,
      );
    }

    await this.appAuthService.resolveProjectForOwner(projectIdentifier, ownerId);

    return this.appAuthService.withProjectClient(projectIdentifier, async (client, projectRef) => {
      await this.appAuthService.ensureSchema(client, projectRef);

      const existingRes = await client.query<{
        client_id: string | null;
        client_secret_enc: string | null;
        scopes: string[] | null;
        redirect_url: string | null;
      }>(
        `SELECT client_id, client_secret_enc, scopes, redirect_url
         FROM auth.auth_providers WHERE provider = $1`,
        [provider],
      );
      const existing = existingRes.rows[0];

      const isOAuth = provider !== 'magic_link';
      const effectiveClientId = isOAuth
        ? dto.client_id !== undefined
          ? dto.client_id.trim() || null
          : existing?.client_id ?? null
        : null;

      let effectiveSecretEnc = existing?.client_secret_enc ?? null;
      if (isOAuth && dto.client_secret !== undefined) {
        const trimmedSecret = dto.client_secret.trim();
        effectiveSecretEnc = trimmedSecret ? encrypt(trimmedSecret) : null;
      }

      if (isOAuth && dto.enabled && (!effectiveClientId || !effectiveSecretEnc)) {
        throw new BadRequestException(
          `Cannot enable ${provider} OAuth without client_id and client_secret`,
        );
      }

      const defaultScopes = isOAuth
        ? OAUTH_PROVIDER_REGISTRY[provider as SupportedOAuthProvider].defaultScopes
        : [];
      const effectiveScopes =
        dto.scopes !== undefined
          ? dto.scopes
          : existing?.scopes && existing.scopes.length > 0
            ? existing.scopes
            : defaultScopes;
      const effectiveRedirectUrl =
        dto.redirect_url !== undefined ? dto.redirect_url.trim() || null : existing?.redirect_url ?? null;

      const saved = await client.query<{
        provider: string;
        enabled: boolean;
        client_id: string | null;
        client_secret_enc: string | null;
        scopes: string[] | null;
        redirect_url: string | null;
        updated_at: Date;
      }>(
        `INSERT INTO auth.auth_providers
           (provider, enabled, client_id, client_secret_enc, scopes, redirect_url, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, NOW())
         ON CONFLICT (provider) DO UPDATE
           SET enabled = EXCLUDED.enabled,
               client_id = EXCLUDED.client_id,
               client_secret_enc = EXCLUDED.client_secret_enc,
               scopes = EXCLUDED.scopes,
               redirect_url = EXCLUDED.redirect_url,
               updated_at = NOW()
         RETURNING provider, enabled, client_id, client_secret_enc, scopes, redirect_url, updated_at`,
        [provider, dto.enabled, effectiveClientId, effectiveSecretEnc, effectiveScopes, effectiveRedirectUrl],
      );

      const row = saved.rows[0]!;
      const apiBase = this.getPublicApiBaseUrl();
      return {
        provider: row.provider,
        label:
          row.provider === 'magic_link'
            ? 'Magic Link / Email OTP'
            : OAUTH_PROVIDER_REGISTRY[row.provider as SupportedOAuthProvider].label,
        category: row.provider === 'magic_link' ? 'passwordless' : 'oauth',
        enabled: row.enabled,
        configured: row.provider === 'magic_link' ? true : Boolean(row.client_id && row.client_secret_enc),
        client_id: row.client_id,
        has_client_secret: Boolean(row.client_secret_enc),
        scopes: row.scopes ?? defaultScopes,
        redirect_url: row.redirect_url,
        callback_url:
          row.provider === 'magic_link'
            ? `${apiBase}/api/v1/projects/${projectRef}/auth/magic-link/verify`
            : `${apiBase}/api/v1/projects/${projectRef}/auth/oauth/${row.provider}/callback`,
        updated_at: row.updated_at,
      };
    });
  }

  async disableProvider(
    projectIdentifier: string,
    ownerId: string,
    provider: string,
  ): Promise<{ provider: string; enabled: boolean }> {
    if (!CONFIGURABLE_PROVIDERS.has(provider)) {
      throw new BadRequestException(`Cannot disable unsupported provider: ${provider}`);
    }
    await this.appAuthService.resolveProjectForOwner(projectIdentifier, ownerId);

    return this.appAuthService.withProjectClient(projectIdentifier, async (client, projectRef) => {
      await this.appAuthService.ensureSchema(client, projectRef);
      await client.query(
        `INSERT INTO auth.auth_providers (provider, enabled, updated_at)
         VALUES ($1, FALSE, NOW())
         ON CONFLICT (provider) DO UPDATE SET enabled = FALSE, updated_at = NOW()`,
        [provider],
      );
      return { provider, enabled: false };
    });
  }

  async buildOAuthStartUrl(
    projectIdentifier: string,
    providerParam: string,
    redirectTo?: string,
    tenantId?: string,
  ): Promise<{ url: string; provider: SupportedOAuthProvider }> {
    const provider = assertOAuthProvider(providerParam);

    return this.appAuthService.withProjectClient(projectIdentifier, async (client, projectRef) => {
      await this.appAuthService.ensureSchema(client, projectRef);

      const res = await client.query<{
        enabled: boolean;
        client_id: string | null;
        client_secret_enc: string | null;
        scopes: string[] | null;
        redirect_url: string | null;
      }>(
        `SELECT enabled, client_id, client_secret_enc, scopes, redirect_url
         FROM auth.auth_providers WHERE provider = $1`,
        [provider],
      );

      const cfg = res.rows[0];
      if (!cfg || !cfg.enabled || !cfg.client_id || !cfg.client_secret_enc) {
        throw new ForbiddenException(`${provider} OAuth provider is not enabled or configured`);
      }

      const safeRedirect = this.validateRedirectUrl(redirectTo || cfg.redirect_url || undefined, cfg.redirect_url);
      const rawState = randomBytes(32).toString('base64url');
      const stateHash = this.sha256(rawState);
      const expiresAt = new Date(Date.now() + OAUTH_STATE_TTL_MS);

      await client.query('DELETE FROM auth.oauth_states WHERE expires_at < NOW()').catch(() => {});
      await client.query(
        `INSERT INTO auth.oauth_states (state_hash, provider, redirect_to, tenant_id, expires_at)
         VALUES ($1, $2, $3, $4, $5)`,
        [stateHash, provider, safeRedirect, tenantId ?? null, expiresAt],
      );

      const callbackUrl = `${this.getPublicApiBaseUrl()}/api/v1/projects/${projectRef}/auth/oauth/${provider}/callback`;
      const url = buildOAuthAuthorizeUrl(provider, {
        clientId: cfg.client_id,
        redirectUri: callbackUrl,
        state: rawState,
        scopes: cfg.scopes ?? undefined,
      });

      return { url, provider };
    });
  }

  async handleOAuthCallback(
    projectIdentifier: string,
    providerParam: string,
    code: string,
    state: string,
    sessionMeta?: SessionMeta,
  ): Promise<{ redirectTo: string | null; auth: TokenPair | MfaChallengeResponse }> {
    const provider = assertOAuthProvider(providerParam);
    if (!code || !state) {
      throw new BadRequestException('OAuth callback missing code or state');
    }

    return this.appAuthService.withProjectClient(projectIdentifier, async (client, projectRef) => {
      await this.appAuthService.ensureSchema(client, projectRef);

      const stateHash = this.sha256(state);
      const stateRes = await client.query<{
        provider: string;
        redirect_to: string | null;
        tenant_id: string | null;
        expires_at: Date;
      }>(
        `DELETE FROM auth.oauth_states
         WHERE state_hash = $1
         RETURNING provider, redirect_to, tenant_id, expires_at`,
        [stateHash],
      );

      const stateRow = stateRes.rows[0];
      if (!stateRow || stateRow.provider !== provider || stateRow.expires_at < new Date()) {
        throw new UnauthorizedException('Invalid or expired OAuth state parameter');
      }

      const cfgRes = await client.query<{
        enabled: boolean;
        client_id: string | null;
        client_secret_enc: string | null;
      }>(
        `SELECT enabled, client_id, client_secret_enc
         FROM auth.auth_providers WHERE provider = $1`,
        [provider],
      );
      const cfg = cfgRes.rows[0];
      if (!cfg || !cfg.enabled || !cfg.client_id || !cfg.client_secret_enc) {
        throw new ForbiddenException(`${provider} OAuth provider is disabled or incomplete`);
      }

      const clientSecret = decrypt(cfg.client_secret_enc);
      const callbackUrl = `${this.getPublicApiBaseUrl()}/api/v1/projects/${projectRef}/auth/oauth/${provider}/callback`;
      const profile = await exchangeOAuthCodeForProfile(provider, {
        code,
        clientId: cfg.client_id,
        clientSecret,
        redirectUri: callbackUrl,
      });

      // Find linked OAuth identity first, else match/create user by email
      const identityRes = await client.query<{ user_id: string }>(
        `SELECT user_id FROM auth.oauth_identities
         WHERE provider = $1 AND provider_user_id = $2`,
        [provider, profile.providerUserId],
      );

      let user: AppUser | undefined;
      if (identityRes.rows[0]) {
        const uRes = await client.query<AppUser>(
          `SELECT id, email, full_name, email_confirmed_at, created_at, updated_at, last_sign_in_at, is_banned
           FROM auth.users WHERE id = $1`,
          [identityRes.rows[0].user_id],
        );
        user = uRes.rows[0];
      }

      if (!user) {
        const existingUserRes = await client.query<AppUser>(
          `UPDATE auth.users
           SET full_name = COALESCE(full_name, $2),
               avatar_url = COALESCE(avatar_url, $3),
               email_confirmed_at = COALESCE(email_confirmed_at, CASE WHEN $4 THEN NOW() ELSE NULL END),
               updated_at = NOW()
           WHERE LOWER(email) = $1
           RETURNING id, email, full_name, email_confirmed_at, created_at, updated_at, last_sign_in_at, is_banned`,
          [profile.email, profile.fullName, profile.avatarUrl, profile.emailVerified],
        );
        user = existingUserRes.rows[0];
      }

      if (!user) {
        const placeholderPass = `!oauth:${provider}:${randomBytes(24).toString('hex')}`;
        const insertRes = await client.query<AppUser>(
          `INSERT INTO auth.users (email, encrypted_password, full_name, avatar_url, email_confirmed_at)
           VALUES ($1, $2, $3, $4, CASE WHEN $5 THEN NOW() ELSE NULL END)
           RETURNING id, email, full_name, email_confirmed_at, created_at, updated_at, last_sign_in_at, is_banned`,
          [profile.email, placeholderPass, profile.fullName, profile.avatarUrl, profile.emailVerified],
        );
        user = insertRes.rows[0]!;
      }

      if (user.is_banned) {
        throw new UnauthorizedException('Account suspended');
      }

      await client.query(
        `INSERT INTO auth.oauth_identities (user_id, provider, provider_user_id, email, profile, updated_at)
         VALUES ($1, $2, $3, $4, $5::jsonb, NOW())
         ON CONFLICT (provider, provider_user_id) DO UPDATE
           SET user_id = EXCLUDED.user_id,
               email = EXCLUDED.email,
               profile = EXCLUDED.profile,
               updated_at = NOW()`,
        [user.id, provider, profile.providerUserId, profile.email, JSON.stringify(profile.raw)],
      );

      if (await this.isUserMfaEnabled(client, user.id)) {
        return {
          redirectTo: stateRow.redirect_to,
          auth: {
            mfa_required: true,
            mfa_token: this.appAuthService.signMfaChallengeToken(user.id, projectRef),
            expires_in: 300,
            factors: ['totp'],
          },
        };
      }

      const tokens = await this.appAuthService.issueSessionForUser(
        client,
        projectRef,
        user,
        stateRow.tenant_id ?? undefined,
        sessionMeta,
      );

      return {
        redirectTo: stateRow.redirect_to,
        auth: tokens,
      };
    });
  }

  // ── 6C. Multi-Factor Authentication (TOTP & Backup Codes) ────────────────

  async getMfaStatus(projectIdentifier: string, userId: string): Promise<MfaStatusSummary> {
    return this.appAuthService.withProjectClient(projectIdentifier, async (client, projectRef) => {
      await this.appAuthService.ensureSchema(client, projectRef);
      const res = await client.query<{
        enabled: boolean;
        verified_at: Date | null;
        backup_codes_hashes: string[] | null;
      }>(
        `SELECT enabled, verified_at, backup_codes_hashes
         FROM auth.user_mfa WHERE user_id = $1`,
        [userId],
      );
      const row = res.rows[0];
      return {
        enabled: Boolean(row?.enabled),
        verified_at: row?.verified_at ?? null,
        remaining_backup_codes: Array.isArray(row?.backup_codes_hashes)
          ? row.backup_codes_hashes.length
          : 0,
      };
    });
  }

  async enrollMfa(
    projectIdentifier: string,
    userId: string,
  ): Promise<{ factor_id: string; secret: string; otpauth_uri: string }> {
    return this.appAuthService.withProjectClient(
      projectIdentifier,
      async (client, projectRef, project) => {
        await this.appAuthService.ensureSchema(client, projectRef);

        const userRes = await client.query<{ email: string }>(
          'SELECT email FROM auth.users WHERE id = $1',
          [userId],
        );
        const user = userRes.rows[0];
        if (!user) throw new NotFoundException('User not found');

        const existingMfa = await client.query<{ enabled: boolean }>(
          'SELECT enabled FROM auth.user_mfa WHERE user_id = $1',
          [userId],
        );
        if (existingMfa.rows[0]?.enabled) {
          throw new BadRequestException('MFA is already enabled for this user');
        }

        const secret = generateTotpSecret();
        const secretEnc = encrypt(secret);
        const otpauthUri = buildOtpAuthUri({
          secret,
          email: user.email,
          issuer: `SkyNode (${project.slug})`,
        });

        const res = await client.query<{ id: string }>(
          `INSERT INTO auth.user_mfa (user_id, secret_enc, enabled, updated_at)
           VALUES ($1, $2, FALSE, NOW())
           ON CONFLICT (user_id) DO UPDATE
             SET secret_enc = EXCLUDED.secret_enc,
                 enabled = FALSE,
                 verified_at = NULL,
                 backup_codes_hashes = '[]'::jsonb,
                 updated_at = NOW()
           RETURNING id`,
          [userId, secretEnc],
        );

        return {
          factor_id: res.rows[0]!.id,
          secret,
          otpauth_uri: otpauthUri,
        };
      },
    );
  }

  async verifyMfaEnrollment(
    projectIdentifier: string,
    userId: string,
    code: string,
  ): Promise<{ enabled: true; backup_codes: string[] }> {
    return this.appAuthService.withProjectClient(projectIdentifier, async (client, projectRef) => {
      await this.appAuthService.ensureSchema(client, projectRef);

      const mfaRes = await client.query<{ secret_enc: string; enabled: boolean }>(
        'SELECT secret_enc, enabled FROM auth.user_mfa WHERE user_id = $1',
        [userId],
      );
      const mfa = mfaRes.rows[0];
      if (!mfa) throw new NotFoundException('No pending MFA enrollment found');

      const secret = decrypt(mfa.secret_enc);
      const matchedStep = verifyTotpCode(secret, code);
      if (matchedStep === null) {
        throw new UnauthorizedException('Invalid TOTP verification code');
      }

      const backupCodes = generateBackupCodes(8);
      const backupHashes = backupCodes.map((c) => this.sha256(c.replace(/-/g, '')));

      await client.query(
        `UPDATE auth.user_mfa
         SET enabled = TRUE,
             verified_at = NOW(),
             last_used_step = $1,
             backup_codes_hashes = $2::jsonb,
             updated_at = NOW()
         WHERE user_id = $3`,
        [matchedStep, JSON.stringify(backupHashes), userId],
      );

      return { enabled: true, backup_codes: backupCodes };
    });
  }

  private async verifyCodeOrBackup(
    client: PoolClient,
    userId: string,
    code: string,
  ): Promise<boolean> {
    const mfaRes = await client.query<{
      secret_enc: string;
      enabled: boolean;
      last_used_step: string | number | null;
      backup_codes_hashes: string[] | null;
    }>(
      `SELECT secret_enc, enabled, last_used_step, backup_codes_hashes
       FROM auth.user_mfa WHERE user_id = $1`,
      [userId],
    );
    const mfa = mfaRes.rows[0];
    if (!mfa || !mfa.enabled) return false;

    const secret = decrypt(mfa.secret_enc);
    const matchedStep = verifyTotpCode(secret, code);
    if (matchedStep !== null) {
      const lastStep = mfa.last_used_step !== null ? Number(mfa.last_used_step) : -1;
      if (matchedStep <= lastStep) {
        throw new UnauthorizedException('TOTP code already consumed; wait for the next 30s code');
      }
      await client.query(
        'UPDATE auth.user_mfa SET last_used_step = $1, updated_at = NOW() WHERE user_id = $2',
        [matchedStep, userId],
      );
      return true;
    }

    // Check single-use backup codes
    const cleaned = code.trim().toUpperCase().replace(/-/g, '');
    const codeHash = this.sha256(cleaned);
    const storedHashes = Array.isArray(mfa.backup_codes_hashes) ? mfa.backup_codes_hashes : [];
    const matchIdx = storedHashes.findIndex((h) => this.safeEqualHex(h, codeHash));
    if (matchIdx >= 0) {
      const remaining = storedHashes.filter((_, idx) => idx !== matchIdx);
      await client.query(
        'UPDATE auth.user_mfa SET backup_codes_hashes = $1::jsonb, updated_at = NOW() WHERE user_id = $2',
        [JSON.stringify(remaining), userId],
      );
      return true;
    }

    return false;
  }

  async verifyMfaChallenge(
    projectIdentifier: string,
    mfaToken: string,
    code: string,
    requestedTenantIdentifier?: string,
    sessionMeta?: SessionMeta,
  ): Promise<TokenPair> {
    return this.appAuthService.withProjectClient(projectIdentifier, async (client, projectRef) => {
      await this.appAuthService.ensureSchema(client, projectRef);

      const { userId } = this.appAuthService.verifyMfaChallengeToken(mfaToken, projectRef);
      const userRes = await client.query<AppUser>(
        `SELECT id, email, full_name, email_confirmed_at, created_at, updated_at, last_sign_in_at, is_banned
         FROM auth.users WHERE id = $1`,
        [userId],
      );
      const user = userRes.rows[0];
      if (!user || user.is_banned) {
        throw new UnauthorizedException('Account not accessible');
      }

      const verified = await this.verifyCodeOrBackup(client, userId, code);
      if (!verified) {
        throw new UnauthorizedException('Invalid MFA code or backup recovery code');
      }

      return this.appAuthService.issueSessionForUser(
        client,
        projectRef,
        user,
        requestedTenantIdentifier,
        sessionMeta,
      );
    });
  }

  async unenrollMfa(
    projectIdentifier: string,
    userId: string,
    code: string,
  ): Promise<{ enabled: false }> {
    return this.appAuthService.withProjectClient(projectIdentifier, async (client, projectRef) => {
      await this.appAuthService.ensureSchema(client, projectRef);
      const verified = await this.verifyCodeOrBackup(client, userId, code);
      if (!verified) {
        throw new UnauthorizedException('Invalid MFA code or backup code');
      }

      await client.query('DELETE FROM auth.user_mfa WHERE user_id = $1', [userId]);
      return { enabled: false };
    });
  }

  async adminResetUserMfa(
    projectIdentifier: string,
    ownerId: string,
    targetUserId: string,
  ): Promise<void> {
    await this.appAuthService.resolveProjectForOwner(projectIdentifier, ownerId);
    await this.appAuthService.withProjectClient(projectIdentifier, async (client, projectRef) => {
      await this.appAuthService.ensureSchema(client, projectRef);
      await client.query('DELETE FROM auth.user_mfa WHERE user_id = $1', [targetUserId]);
    });
  }

  // ── 6C-2. Active Sessions & Revocation (End-User + Admin) ────────────────

  async listUserSessions(
    projectIdentifier: string,
    userId: string,
    currentSessionId?: string,
  ): Promise<ActiveSessionSummary[]> {
    return this.appAuthService.withProjectClient(projectIdentifier, async (client, projectRef) => {
      await this.appAuthService.ensureSchema(client, projectRef);
      const res = await client.query<ActiveSessionSummary>(
        `SELECT s.id, s.user_id, s.active_tenant_id, t.slug AS active_tenant_slug,
                s.user_agent, s.ip, s.created_at, s.updated_at, s.refresh_token_expires_at
         FROM auth.sessions s
         LEFT JOIN auth.tenants t ON t.id = s.active_tenant_id
         WHERE s.user_id = $1
           AND s.refresh_token_expires_at > NOW()
         ORDER BY s.updated_at DESC`,
        [userId],
      );
      return res.rows.map((r) => ({
        ...r,
        is_current: currentSessionId ? r.id === currentSessionId : false,
      }));
    });
  }

  async revokeUserSession(
    projectIdentifier: string,
    userId: string,
    sessionId: string,
  ): Promise<void> {
    await this.appAuthService.withProjectClient(projectIdentifier, async (client, projectRef) => {
      await this.appAuthService.ensureSchema(client, projectRef);
      const res = await client.query(
        'DELETE FROM auth.sessions WHERE id = $1 AND user_id = $2',
        [sessionId, userId],
      );
      if (!res.rowCount || res.rowCount === 0) {
        throw new NotFoundException('Session not found');
      }
    });
  }

  async revokeOtherUserSessions(
    projectIdentifier: string,
    userId: string,
    currentSessionId?: string,
    scope: 'others' | 'all' = 'others',
  ): Promise<{ revokedCount: number }> {
    return this.appAuthService.withProjectClient(projectIdentifier, async (client, projectRef) => {
      await this.appAuthService.ensureSchema(client, projectRef);
      const res =
        scope === 'all' || !currentSessionId
          ? await client.query('DELETE FROM auth.sessions WHERE user_id = $1', [userId])
          : await client.query(
              'DELETE FROM auth.sessions WHERE user_id = $1 AND id != $2',
              [userId, currentSessionId],
            );
      return { revokedCount: res.rowCount ?? 0 };
    });
  }

  async adminListSessions(
    projectIdentifier: string,
    ownerId: string,
    targetUserId?: string,
  ): Promise<ActiveSessionSummary[]> {
    await this.appAuthService.resolveProjectForOwner(projectIdentifier, ownerId);

    return this.appAuthService.withProjectClient(projectIdentifier, async (client, projectRef) => {
      await this.appAuthService.ensureSchema(client, projectRef);
      const params: unknown[] = [];
      let filterSql = 'WHERE s.refresh_token_expires_at > NOW()';
      if (targetUserId) {
        params.push(targetUserId);
        filterSql += ` AND s.user_id = $1`;
      }

      const res = await client.query<ActiveSessionSummary>(
        `SELECT s.id, s.user_id, u.email AS user_email, u.full_name AS user_name,
                s.active_tenant_id, t.slug AS active_tenant_slug,
                s.user_agent, s.ip, s.created_at, s.updated_at, s.refresh_token_expires_at
         FROM auth.sessions s
         JOIN auth.users u ON u.id = s.user_id
         LEFT JOIN auth.tenants t ON t.id = s.active_tenant_id
         ${filterSql}
         ORDER BY s.updated_at DESC
         LIMIT 100`,
        params,
      );
      return res.rows;
    });
  }

  async adminRevokeSession(
    projectIdentifier: string,
    ownerId: string,
    sessionId: string,
  ): Promise<void> {
    await this.appAuthService.resolveProjectForOwner(projectIdentifier, ownerId);
    await this.appAuthService.withProjectClient(projectIdentifier, async (client, projectRef) => {
      await this.appAuthService.ensureSchema(client, projectRef);
      const res = await client.query('DELETE FROM auth.sessions WHERE id = $1', [sessionId]);
      if (!res.rowCount || res.rowCount === 0) {
        throw new NotFoundException('Session not found');
      }
    });
  }
}
