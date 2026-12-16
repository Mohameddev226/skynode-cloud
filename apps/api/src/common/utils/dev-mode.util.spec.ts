import { devAuthTokensExposed, devAuthTokensExposedByConfig, isLocalDevelopment } from './dev-mode.util';

describe('dev-mode util (C3: development-only token exposure)', () => {
  const LOCAL = { NODE_ENV: 'development', AUTH_EXPOSE_DEV_TOKENS: 'true', API_URL: 'http://localhost:4000' };

  it.each([
    ['all three set (localhost)', LOCAL, true],
    ['127.0.0.1', { ...LOCAL, API_URL: 'http://127.0.0.1:4000/' }, true],
    ['[::1]', { ...LOCAL, API_URL: 'http://[::1]:4000' }, true],
    ['API_URL unset (defaults to localhost)', { NODE_ENV: 'development', AUTH_EXPOSE_DEV_TOKENS: 'true' }, true],
    ['NODE_ENV unset', { AUTH_EXPOSE_DEV_TOKENS: 'true', API_URL: 'http://localhost:4000' }, false],
    ['NODE_ENV=production', { ...LOCAL, NODE_ENV: 'production' }, false],
    ['NODE_ENV=test', { ...LOCAL, NODE_ENV: 'test' }, false],
    ['NODE_ENV=Development (case matters)', { ...LOCAL, NODE_ENV: 'Development' }, false],
    ['flag missing', { NODE_ENV: 'development', API_URL: 'http://localhost:4000' }, false],
    ['flag "1"', { ...LOCAL, AUTH_EXPOSE_DEV_TOKENS: '1' }, false],
    ['flag "TRUE"', { ...LOCAL, AUTH_EXPOSE_DEV_TOKENS: 'TRUE' }, false],
    ['public API_URL', { ...LOCAL, API_URL: 'https://skynode-cloud.example.com' }, false],
    ['look-alike host localhost.evil.com', { ...LOCAL, API_URL: 'http://localhost.evil.com' }, false],
    ['credentials trick http://localhost@evil.com', { ...LOCAL, API_URL: 'http://localhost@evil.com' }, false],
    ['unparsable API_URL', { ...LOCAL, API_URL: 'not a url' }, false],
  ])('%s -> %p', (_label, env, expected) => {
    expect(devAuthTokensExposed(env)).toBe(expected);
    expect(devAuthTokensExposedByConfig({ get: (k: string) => (env as Record<string, string>)[k] })).toBe(expected);
  });

  it('ConfigService values that are not strings never enable it', () => {
    expect(devAuthTokensExposedByConfig({ get: (k: string) => (k === 'AUTH_EXPOSE_DEV_TOKENS' ? true : (LOCAL as any)[k]) })).toBe(false);
  });

  it('isLocalDevelopment requires NODE_ENV=development exactly', () => {
    expect(isLocalDevelopment({ NODE_ENV: 'development' })).toBe(true);
    expect(isLocalDevelopment({})).toBe(false);
  });
});
