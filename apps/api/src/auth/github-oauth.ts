import { randomBytes, timingSafeEqual } from 'crypto';
import { apiBaseUrl, isLocalDevelopment } from '../common/utils/dev-mode.util';

/**
 * Platform "Continue with GitHub" sign-in: configuration, CSRF `state` handling
 * and the GitHub API client. Everything here fails closed.
 *
 * Modes
 *  - real:     GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET are set. The callback's
 *              `code` is always exchanged with GitHub — a "mock_…" code is just an
 *              invalid code that GitHub rejects.
 *  - mock:     ONLY when NODE_ENV=development AND GITHUB_OAUTH_MOCK=true AND the
 *              API runs on a loopback URL. Signs in a fixed local developer.
 *  - disabled: anything else. GitHub sign-in is refused; nothing is mocked.
 */

export type GithubOAuthMode = 'real' | 'mock' | 'disabled';

export interface GithubOAuthEnv {
  NODE_ENV?: string;
  API_URL?: string;
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  GITHUB_OAUTH_MOCK?: string;
}

/** Short-lived cookie binding the OAuth round trip to the browser that started it. */
export const GITHUB_STATE_COOKIE = 'skynode_oauth_state';
/** The cookie is only ever sent to the two GitHub sign-in routes. */
export const GITHUB_STATE_COOKIE_PATH = '/api/v1/auth/github';
export const GITHUB_STATE_TTL_MS = 10 * 60 * 1000;

/** The one code the local-development mock redirect produces. */
export const GITHUB_MOCK_CODE = 'mock_github_dev';
/**
 * Email of the RETIRED mock account. Builds up to 69e3681 signed ANYONE in as this
 * account, also in production. It is kept only so that it can be refused: no session
 * of this account is accepted (AuthService.validateSession), and no GitHub identity
 * can claim it.
 */
export const RETIRED_GITHUB_MOCK_EMAIL = 'github.developer@skynode.dev';
/**
 * The identity the local-development mock signs in. Deliberately NOT the retired
 * address above (whose sessions are always refused). ".invalid" is a reserved,
 * undeliverable domain, so no real mailbox or verified GitHub email can match it.
 */
export const GITHUB_MOCK_EMAIL = 'github.mock@skynode.invalid';

const normalizedEmail = (email: unknown): string =>
  typeof email === 'string' ? email.trim().toLowerCase() : '';

/** True for the retired mock account, whose sessions are never accepted. */
export function isRetiredGithubMockEmail(email: unknown): boolean {
  return normalizedEmail(email) === RETIRED_GITHUB_MOCK_EMAIL;
}

/** Emails no real GitHub identity may sign in as: the retired account and the local mock's. */
export function isReservedGithubMockEmail(email: unknown): boolean {
  const e = normalizedEmail(email);
  return e === RETIRED_GITHUB_MOCK_EMAIL || e === GITHUB_MOCK_EMAIL;
}

// Shared with the other development-only switches (see common/utils/dev-mode.util.ts).
export { apiBaseUrl, isLocalDevelopment };

export function resolveGithubOAuthMode(env: GithubOAuthEnv): GithubOAuthMode {
  if (env.GITHUB_OAUTH_MOCK === 'true' && isLocalDevelopment(env)) return 'mock';
  if (env.GITHUB_CLIENT_ID?.trim() && env.GITHUB_CLIENT_SECRET?.trim()) return 'real';
  return 'disabled';
}

/** True when someone asked for the mock outside local development (it is ignored). */
export function isMockRequestedButRefused(env: GithubOAuthEnv): boolean {
  return env.GITHUB_OAUTH_MOCK === 'true' && !isLocalDevelopment(env);
}

// ── CSRF state ────────────────────────────────────────────────────────────

export function generateOAuthState(): string {
  return randomBytes(32).toString('base64url');
}

/** Constant-time comparison of the state cookie with the `state` query parameter. */
export function oauthStatesMatch(expected: unknown, received: unknown): boolean {
  if (typeof expected !== 'string' || typeof received !== 'string') return false;
  if (expected.length < 32) return false; // never accept an empty or forged short value
  const a = Buffer.from(expected);
  const b = Buffer.from(received);
  return a.length === b.length && timingSafeEqual(a, b);
}

// ── Errors (user-facing text is fixed; details stay in the server log) ──

export type GithubLoginFailure =
  | 'not_configured'
  | 'state'
  | 'denied'
  | 'no_verified_email'
  | 'account_exists_unverified'
  | 'blocked_identity'
  | 'upstream';

export const GITHUB_LOGIN_MESSAGES: Record<GithubLoginFailure, string> = {
  not_configured: 'GitHub sign-in is not available. Please sign in with your email and password.',
  state: 'GitHub sign-in could not be completed. Please try again.',
  denied: 'GitHub sign-in was cancelled.',
  no_verified_email: 'Your GitHub account needs a verified primary email address to sign in.',
  account_exists_unverified:
    'An account with this email already exists. Please sign in with your email and password.',
  blocked_identity: 'GitHub sign-in failed. Please try again.',
  upstream: 'GitHub sign-in failed. Please try again.',
};

/** Makes untrusted text safe for a single log line (no newlines or control characters). */
export function logSafe(value: unknown, max = 64): string {
  return String(value).replace(/[^A-Za-z0-9_.:@+-]/g, '?').slice(0, max);
}

export class GithubLoginError extends Error {
  constructor(
    readonly failure: GithubLoginFailure,
    /** Server-side detail for the log; never shown to the user. */
    readonly detail: string = failure,
  ) {
    super(detail);
    this.name = 'GithubLoginError';
  }
}

// ── GitHub API client ─────────────────────────────────────────────────────

export interface VerifiedGithubIdentity {
  githubId: number;
  login: string;
  name: string;
  avatarUrl: string | null;
  /** GitHub's PRIMARY email, which GitHub has VERIFIED; lower-cased. */
  email: string;
}

export const MOCK_GITHUB_IDENTITY: VerifiedGithubIdentity = {
  githubId: 0,
  login: 'local-developer',
  name: 'Local GitHub Mock',
  avatarUrl: 'https://avatars.githubusercontent.com/u/9919?v=4',
  email: GITHUB_MOCK_EMAIL,
};

const GITHUB_TIMEOUT_MS = 8_000;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

async function githubJson(
  fetchImpl: FetchLike,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<unknown> {
  const host = new URL(url).host;
  let res: Response;
  try {
    res = await fetchImpl(url, {
      ...init,
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err: any) {
    throw new GithubLoginError('upstream', `request to ${host} failed (${err?.name ?? 'error'})`);
  }
  if (!res.ok) {
    throw new GithubLoginError('upstream', `${host} answered HTTP ${res.status}`);
  }
  try {
    return await res.json();
  } catch {
    throw new GithubLoginError('upstream', `${host} returned a non-JSON response`);
  }
}

function apiHeaders(accessToken: string): Record<string, string> {
  return {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${accessToken}`,
    'User-Agent': 'SkyNode-Cloud',
    'X-GitHub-Api-Version': '2022-11-28',
  };
}

/**
 * Exchanges an authorization code with GitHub and returns the identity GitHub
 * vouches for. Throws GithubLoginError unless GitHub confirms a verified
 * primary email; never falls back to unverified, public-profile or noreply
 * addresses.
 */
export async function fetchVerifiedGithubIdentity(
  params: { clientId: string; clientSecret: string; code: string },
  fetchImpl: FetchLike = (input, init) => fetch(input, init),
  timeoutMs: number = GITHUB_TIMEOUT_MS,
): Promise<VerifiedGithubIdentity> {
  const token = (await githubJson(fetchImpl, 'https://github.com/login/oauth/access_token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': 'SkyNode-Cloud' },
    body: JSON.stringify({ client_id: params.clientId, client_secret: params.clientSecret, code: params.code }),
  }, timeoutMs)) as Record<string, unknown> | null;
  const accessToken = token?.['access_token'];
  if (typeof accessToken !== 'string' || accessToken.length === 0) {
    const reason = typeof token?.['error'] === 'string' ? (token['error'] as string) : 'no access_token';
    throw new GithubLoginError('upstream', `code exchange refused by GitHub (${logSafe(reason)})`);
  }

  const profile = (await githubJson(fetchImpl, 'https://api.github.com/user', {
    headers: apiHeaders(accessToken),
  }, timeoutMs)) as Record<string, unknown> | null;
  const githubId = profile?.['id'];
  const login = profile?.['login'];
  if (typeof githubId !== 'number' || !Number.isSafeInteger(githubId) || githubId <= 0 ||
      typeof login !== 'string' || !LOGIN_RE.test(login)) {
    throw new GithubLoginError('upstream', 'GitHub returned an unexpected user profile');
  }

  const emails = await githubJson(fetchImpl, 'https://api.github.com/user/emails', {
    headers: apiHeaders(accessToken),
  }, timeoutMs);
  if (!Array.isArray(emails)) {
    throw new GithubLoginError('upstream', 'GitHub returned an unexpected email list');
  }
  const primary = emails.find(
    (e: any) => e && e.primary === true && e.verified === true && typeof e.email === 'string',
  ) as { email: string } | undefined;
  const email = primary?.email.trim().toLowerCase() ?? '';
  if (!email || email.length > 255 || !EMAIL_RE.test(email) || email.endsWith('@users.noreply.github.com')) {
    throw new GithubLoginError('no_verified_email', `GitHub user ${login} has no usable verified primary email`);
  }

  const rawName = typeof profile?.['name'] === 'string' ? (profile['name'] as string).trim() : '';
  const rawAvatar = profile?.['avatar_url'];
  return {
    githubId,
    login,
    name: (rawName || login).slice(0, 100),
    avatarUrl:
      typeof rawAvatar === 'string' && rawAvatar.length <= 500 && /^https:\/\/\S+$/.test(rawAvatar)
        ? rawAvatar
        : null,
    email,
  };
}
