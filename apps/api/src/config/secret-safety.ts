/**
 * Values for JWT_SECRET / ENCRYPTION_KEY that are published in this repository (.env.example
 * and code fallbacks). With one of them, anyone can forge end-user tokens or derive every
 * project's API keys, so a shared deployment must never run with them.
 */
const PUBLIC_EXAMPLE_SECRETS = new Set([
  'CHANGE_ME_TO_A_RANDOM_64_CHAR_STRING',
  'CHANGE_ME_TO_A_RANDOM_64_HEX_CHAR_STRING',
  'change-me-jwt-secret',
  'skynode-jwt-secret-change-in-prod',
  '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
]);

export const CHECKED_SECRET_VARS = ['JWT_SECRET', 'ENCRYPTION_KEY'] as const;

/** Local development and the test suite may use example values; everything else may not. */
export function isSharedDeployment(env: { NODE_ENV?: string }): boolean {
  return env.NODE_ENV !== 'development' && env.NODE_ENV !== 'test';
}

/** Names of the secret variables that hold a published example value. */
export function publicExampleSecrets(env: Record<string, string | undefined>): string[] {
  return CHECKED_SECRET_VARS.filter((name) => {
    const value = env[name]?.trim();
    return value !== undefined && PUBLIC_EXAMPLE_SECRETS.has(value);
  });
}

/** Names of the secret variables that are present but shorter than 32 characters. */
export function shortSecrets(env: Record<string, string | undefined>): string[] {
  return CHECKED_SECRET_VARS.filter((name) => {
    const value = env[name]?.trim();
    return value !== undefined && value.length > 0 && value.length < 32;
  });
}
