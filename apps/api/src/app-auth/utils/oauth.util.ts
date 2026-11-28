import { BadRequestException, UnauthorizedException } from '@nestjs/common';

export type SupportedOAuthProvider = 'google' | 'github' | 'discord';

export interface OAuthProviderDescriptor {
  id: SupportedOAuthProvider;
  label: string;
  authUrl: string;
  tokenUrl: string;
  defaultScopes: string[];
  extraAuthParams?: Record<string, string>;
}

export interface NormalizedOAuthProfile {
  provider: SupportedOAuthProvider;
  providerUserId: string;
  email: string;
  fullName: string | null;
  avatarUrl: string | null;
  emailVerified: boolean;
  raw: Record<string, unknown>;
}

export const OAUTH_PROVIDER_REGISTRY: Record<SupportedOAuthProvider, OAuthProviderDescriptor> = {
  google: {
    id: 'google',
    label: 'Google OAuth',
    authUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    defaultScopes: ['openid', 'email', 'profile'],
    extraAuthParams: { access_type: 'offline', prompt: 'consent' },
  },
  github: {
    id: 'github',
    label: 'GitHub OAuth',
    authUrl: 'https://github.com/login/oauth/authorize',
    tokenUrl: 'https://github.com/login/oauth/access_token',
    defaultScopes: ['read:user', 'user:email'],
  },
  discord: {
    id: 'discord',
    label: 'Discord OAuth',
    authUrl: 'https://discord.com/api/oauth2/authorize',
    tokenUrl: 'https://discord.com/api/oauth2/token',
    defaultScopes: ['identify', 'email'],
  },
};

export function assertOAuthProvider(provider: string): SupportedOAuthProvider {
  if (provider === 'google' || provider === 'github' || provider === 'discord') {
    return provider;
  }
  throw new BadRequestException(`Unsupported OAuth provider: ${provider}`);
}

export function buildOAuthAuthorizeUrl(
  provider: SupportedOAuthProvider,
  params: {
    clientId: string;
    redirectUri: string;
    state: string;
    scopes?: string[];
  },
): string {
  const spec = OAUTH_PROVIDER_REGISTRY[provider];
  const scopes = params.scopes && params.scopes.length > 0 ? params.scopes : spec.defaultScopes;

  const qs = new URLSearchParams({
    client_id: params.clientId,
    redirect_uri: params.redirectUri,
    response_type: 'code',
    scope: scopes.join(' '),
    state: params.state,
    ...(spec.extraAuthParams ?? {}),
  });

  return `${spec.authUrl}?${qs.toString()}`;
}

export async function exchangeOAuthCodeForProfile(
  provider: SupportedOAuthProvider,
  params: {
    code: string;
    clientId: string;
    clientSecret: string;
    redirectUri: string;
  },
): Promise<NormalizedOAuthProfile> {
  const spec = OAUTH_PROVIDER_REGISTRY[provider];

  const body = new URLSearchParams({
    client_id: params.clientId,
    client_secret: params.clientSecret,
    code: params.code,
    redirect_uri: params.redirectUri,
    grant_type: 'authorization_code',
  });

  const tokenRes = await fetch(spec.tokenUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
    },
    body: body.toString(),
  });

  const tokenJson = (await tokenRes.json().catch(() => ({}))) as Record<string, any>;
  if (!tokenRes.ok || !tokenJson.access_token) {
    throw new UnauthorizedException(
      tokenJson.error_description || tokenJson.error || `Failed ${spec.label} token exchange`,
    );
  }

  const accessToken = String(tokenJson.access_token);

  if (provider === 'google') {
    const userRes = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    const profile = (await userRes.json().catch(() => ({}))) as Record<string, any>;
    if (!userRes.ok || !profile.sub || !profile.email) {
      throw new UnauthorizedException('Google OAuth did not return an email address');
    }
    return {
      provider,
      providerUserId: String(profile.sub),
      email: String(profile.email).trim().toLowerCase(),
      fullName: profile.name ? String(profile.name) : null,
      avatarUrl: profile.picture ? String(profile.picture) : null,
      emailVerified: Boolean(profile.email_verified),
      raw: profile,
    };
  }

  if (provider === 'github') {
    const userRes = await fetch('https://api.github.com/user', {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/vnd.github+json',
        'User-Agent': 'SkyNode-Cloud-Auth',
      },
    });
    const profile = (await userRes.json().catch(() => ({}))) as Record<string, any>;
    if (!userRes.ok || !profile.id) {
      throw new UnauthorizedException('Failed to fetch GitHub user profile');
    }

    let email: string | null = profile.email ? String(profile.email) : null;
    let verified = false;

    const emailRes = await fetch('https://api.github.com/user/emails', {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/vnd.github+json',
        'User-Agent': 'SkyNode-Cloud-Auth',
      },
    });
    if (emailRes.ok) {
      const emails = (await emailRes.json().catch(() => [])) as Array<{
        email: string;
        primary: boolean;
        verified: boolean;
      }>;
      const primaryVerified = emails.find((e) => e.primary && e.verified);
      const anyVerified = emails.find((e) => e.verified);
      const chosen = primaryVerified ?? anyVerified;
      if (chosen) {
        email = chosen.email;
        verified = Boolean(chosen.verified);
      }
    }

    if (!email) {
      throw new UnauthorizedException(
        'GitHub OAuth requires a verified email address on the user account',
      );
    }

    return {
      provider,
      providerUserId: String(profile.id),
      email: email.trim().toLowerCase(),
      fullName: profile.name ? String(profile.name) : profile.login ? String(profile.login) : null,
      avatarUrl: profile.avatar_url ? String(profile.avatar_url) : null,
      emailVerified: verified,
      raw: profile,
    };
  }

  // Discord
  const userRes = await fetch('https://discord.com/api/users/@me', {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  const profile = (await userRes.json().catch(() => ({}))) as Record<string, any>;
  if (!userRes.ok || !profile.id || !profile.email) {
    throw new UnauthorizedException('Discord OAuth did not return an email address');
  }

  const avatarUrl = profile.avatar
    ? `https://cdn.discordapp.com/avatars/${profile.id}/${profile.avatar}.png`
    : null;

  return {
    provider: 'discord',
    providerUserId: String(profile.id),
    email: String(profile.email).trim().toLowerCase(),
    fullName: profile.global_name
      ? String(profile.global_name)
      : profile.username
        ? String(profile.username)
        : null,
    avatarUrl,
    emailVerified: Boolean(profile.verified),
    raw: profile,
  };
}
