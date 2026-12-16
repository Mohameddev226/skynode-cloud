/**
 * Development-only conveniences, decided in one place. Everything here fails closed:
 * an unset NODE_ENV, "test", staging or production never qualifies.
 */

export interface DevModeEnv {
  NODE_ENV?: string;
  API_URL?: string;
  AUTH_EXPOSE_DEV_TOKENS?: string;
}

const DEFAULT_API_URL = 'http://localhost:4000';
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

export function apiBaseUrl(env: DevModeEnv): string {
  return (env.API_URL?.trim() || DEFAULT_API_URL).replace(/\/+$/, '');
}

/** True only for an explicitly configured local development API on a loopback address. */
export function isLocalDevelopment(env: DevModeEnv): boolean {
  if (env.NODE_ENV !== 'development') return false;
  try {
    return LOOPBACK_HOSTS.has(new URL(apiBaseUrl(env)).hostname.toLowerCase());
  } catch {
    return false;
  }
}

/**
 * Whether one-time auth secrets (password recovery and email verification tokens,
 * magic-link tokens and one-time codes) may be returned in API responses and e-mail
 * bodies printed to the log, so these flows can be tried locally without a mail server.
 *
 * Requires ALL of: NODE_ENV=development, AUTH_EXPOSE_DEV_TOKENS=true and a loopback API_URL.
 */
export function devAuthTokensExposed(env: DevModeEnv): boolean {
  return env.AUTH_EXPOSE_DEV_TOKENS === 'true' && isLocalDevelopment(env);
}

/** Same decision, reading the values through Nest's ConfigService (which also sees .env files). */
export function devAuthTokensExposedByConfig(config: { get(key: string): unknown }): boolean {
  const read = (key: string): string | undefined => {
    const value = config.get(key);
    return typeof value === 'string' ? value : undefined;
  };
  return devAuthTokensExposed({
    NODE_ENV: read('NODE_ENV'),
    API_URL: read('API_URL'),
    AUTH_EXPOSE_DEV_TOKENS: read('AUTH_EXPOSE_DEV_TOKENS'),
  });
}
