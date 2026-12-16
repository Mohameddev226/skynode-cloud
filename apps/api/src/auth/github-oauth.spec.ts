import {
  GITHUB_MOCK_EMAIL,
  GithubLoginError,
  RETIRED_GITHUB_MOCK_EMAIL,
  fetchVerifiedGithubIdentity,
  generateOAuthState,
  isMockRequestedButRefused,
  isReservedGithubMockEmail,
  isRetiredGithubMockEmail,
  logSafe,
  oauthStatesMatch,
  resolveGithubOAuthMode,
} from './github-oauth';

/** H1 — GitHub sign-in: configuration, CSRF state and identity verification. */
describe('GitHub OAuth', () => {
  describe('mode resolution (mock only in explicitly configured local development)', () => {
    const creds = { GITHUB_CLIENT_ID: 'id', GITHUB_CLIENT_SECRET: 'secret' };
    it.each([
      ['production, credentials', { NODE_ENV: 'production', ...creds }, 'real'],
      ['production, no credentials (today on Render)', { NODE_ENV: 'production' }, 'disabled'],
      ['production, mock flag, no credentials', { NODE_ENV: 'production', GITHUB_OAUTH_MOCK: 'true' }, 'disabled'],
      ['production, mock flag, credentials', { NODE_ENV: 'production', GITHUB_OAUTH_MOCK: 'true', ...creds }, 'real'],
      ['NODE_ENV unset, no credentials', {}, 'disabled'],
      ['NODE_ENV unset, mock flag', { GITHUB_OAUTH_MOCK: 'true' }, 'disabled'],
      ['test, mock flag', { NODE_ENV: 'test', GITHUB_OAUTH_MOCK: 'true' }, 'disabled'],
      ['development, no flag', { NODE_ENV: 'development' }, 'disabled'],
      ['development, flag "1"', { NODE_ENV: 'development', GITHUB_OAUTH_MOCK: '1' }, 'disabled'],
      ['development, flag "TRUE"', { NODE_ENV: 'development', GITHUB_OAUTH_MOCK: 'TRUE' }, 'disabled'],
      ['development, flag, default API_URL', { NODE_ENV: 'development', GITHUB_OAUTH_MOCK: 'true' }, 'mock'],
      ['development, flag, 127.0.0.1', { NODE_ENV: 'development', GITHUB_OAUTH_MOCK: 'true', API_URL: 'http://127.0.0.1:4000' }, 'mock'],
      ['development, flag, [::1]', { NODE_ENV: 'development', GITHUB_OAUTH_MOCK: 'true', API_URL: 'http://[::1]:4000/' }, 'mock'],
      ['development, flag, PUBLIC API_URL', { NODE_ENV: 'development', GITHUB_OAUTH_MOCK: 'true', API_URL: 'https://skynode-cloud.onrender.com' }, 'disabled'],
      ['development, flag, look-alike host', { NODE_ENV: 'development', GITHUB_OAUTH_MOCK: 'true', API_URL: 'http://localhost.evil.example' }, 'disabled'],
      ['development, flag, garbage API_URL', { NODE_ENV: 'development', GITHUB_OAUTH_MOCK: 'true', API_URL: 'not a url' }, 'disabled'],
      ['development, credentials, no flag', { NODE_ENV: 'development', ...creds }, 'real'],
      ['only client id', { NODE_ENV: 'production', GITHUB_CLIENT_ID: 'id' }, 'disabled'],
      ['blank credentials', { NODE_ENV: 'production', GITHUB_CLIENT_ID: ' ', GITHUB_CLIENT_SECRET: ' ' }, 'disabled'],
    ])('%s → %s', (_label, env, expected) => {
      expect(resolveGithubOAuthMode(env as any)).toBe(expected);
    });

    it('reports a mock flag that is being ignored', () => {
      expect(isMockRequestedButRefused({ NODE_ENV: 'production', GITHUB_OAUTH_MOCK: 'true' })).toBe(true);
      expect(isMockRequestedButRefused({ NODE_ENV: 'development', GITHUB_OAUTH_MOCK: 'true' })).toBe(false);
      expect(isMockRequestedButRefused({ NODE_ENV: 'production' })).toBe(false);
    });
  });

  describe('CSRF state', () => {
    it('generates long, unpredictable, URL-safe values', () => {
      const states = new Set(Array.from({ length: 200 }, () => generateOAuthState()));
      expect(states.size).toBe(200);
      for (const s of states) expect(s).toMatch(/^[A-Za-z0-9_-]{43}$/);
    });

    it('matches only an identical value', () => {
      const s = generateOAuthState();
      expect(oauthStatesMatch(s, s)).toBe(true);
      expect(oauthStatesMatch(s, generateOAuthState())).toBe(false);
      expect(oauthStatesMatch(s, s.slice(0, -1))).toBe(false);
      expect(oauthStatesMatch(s, `${s}x`)).toBe(false);
    });

    it.each([
      ['no cookie', undefined, 'x'.repeat(43)],
      ['no parameter', 'x'.repeat(43), undefined],
      ['both empty', '', ''],
      ['short equal values', 'abc', 'abc'],
      ['array parameter', 'x'.repeat(43), ['x'.repeat(43)]],
      ['multi-byte look-alike', 'x'.repeat(43), `${'x'.repeat(42)}é`],
    ])('rejects %s', (_label, expected, received) => {
      expect(oauthStatesMatch(expected, received)).toBe(false);
    });
  });

  describe('fetchVerifiedGithubIdentity (only a verified primary email is trusted)', () => {
    const params = { clientId: 'cid', clientSecret: 'csecret', code: 'code123' };
    type Script = { token?: unknown; tokenStatus?: number; user?: unknown; userStatus?: number; emails?: unknown; raw?: string };
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

    function fakeGithub(script: Script) {
      const calls: Array<{ url: string; init: RequestInit }> = [];
      const fetchImpl = jest.fn(async (url: string, init: RequestInit = {}) => {
        calls.push({ url, init });
        if (url === 'https://github.com/login/oauth/access_token') {
          if (script.raw !== undefined) return new Response(script.raw, { status: 200 });
          return json(script.token ?? { access_token: 'gho_token', token_type: 'bearer' }, script.tokenStatus);
        }
        if (url === 'https://api.github.com/user') {
          return json(script.user ?? { id: 42, login: 'octo-dev', name: 'Octo Dev', avatar_url: 'https://avatars.githubusercontent.com/u/42' }, script.userStatus);
        }
        if (url === 'https://api.github.com/user/emails') {
          return json(script.emails ?? [{ email: 'Octo.Dev@Example.test', primary: true, verified: true }]);
        }
        throw new Error(`unexpected URL ${url}`);
      });
      return { fetchImpl, calls };
    }

    it('returns the verified primary email (lower-cased) and the profile', async () => {
      const { fetchImpl, calls } = fakeGithub({});
      await expect(fetchVerifiedGithubIdentity(params, fetchImpl)).resolves.toEqual({
        githubId: 42,
        login: 'octo-dev',
        name: 'Octo Dev',
        avatarUrl: 'https://avatars.githubusercontent.com/u/42',
        email: 'octo.dev@example.test',
      });
      const body = JSON.parse(String(calls[0]!.init.body));
      expect(body).toEqual({ client_id: 'cid', client_secret: 'csecret', code: 'code123' });
      expect((calls[1]!.init.headers as Record<string, string>).Authorization).toBe('Bearer gho_token');
      expect((calls[2]!.init.headers as Record<string, string>).Authorization).toBe('Bearer gho_token');
      for (const c of calls) expect(c.init.redirect).toBe('error');
    });

    it('treats a "mock_" code like any other code: it is sent to GitHub and refused there', async () => {
      const { fetchImpl, calls } = fakeGithub({ token: { error: 'bad_verification_code' } });
      const err = await fetchVerifiedGithubIdentity({ ...params, code: 'mock_github_dev' }, fetchImpl).catch((e) => e);
      expect(err).toBeInstanceOf(GithubLoginError);
      expect(err.failure).toBe('upstream');
      expect(JSON.parse(String(calls[0]!.init.body)).code).toBe('mock_github_dev');
      expect(calls).toHaveLength(1);
    });

    it.each([
      ['no verified email at all', [{ email: 'victim@example.test', primary: true, verified: false }]],
      ['verified but not primary', [{ email: 'a@example.test', primary: false, verified: true }]],
      ['unverified primary next to a verified secondary', [
        { email: 'victim@example.test', primary: true, verified: false },
        { email: 'mine@example.test', primary: false, verified: true },
      ]],
      ['noreply primary', [{ email: '42+octo@users.noreply.github.com', primary: true, verified: true }]],
      ['empty list', []],
      ['malformed address', [{ email: 'not-an-email', primary: true, verified: true }]],
      ['over-long address', [{ email: `${'a'.repeat(250)}@x.test`, primary: true, verified: true }]],
      ['verified as a string', [{ email: 'a@example.test', primary: true, verified: 'true' }]],
    ])('refuses (no_verified_email): %s', async (_label, emails) => {
      const { fetchImpl } = fakeGithub({ emails });
      const err = await fetchVerifiedGithubIdentity(params, fetchImpl).catch((e) => e);
      expect(err).toBeInstanceOf(GithubLoginError);
      expect(err.failure).toBe('no_verified_email');
    });

    it('ignores the public profile email; only the verified primary counts', async () => {
      const { fetchImpl } = fakeGithub({
        user: { id: 7, login: 'mallory', email: 'victim@example.test' },
        emails: [{ email: 'mallory@example.test', primary: true, verified: true }],
      });
      await expect(fetchVerifiedGithubIdentity(params, fetchImpl)).resolves.toMatchObject({
        email: 'mallory@example.test',
      });
    });

    it.each([
      ['token endpoint HTTP 500', { tokenStatus: 500 }],
      ['token endpoint not JSON', { raw: '<html>oops</html>' }],
      ['token endpoint error', { token: { error: 'incorrect_client_credentials' } }],
      ['profile HTTP 401', { userStatus: 401 }],
      ['profile without numeric id', { user: { id: '42', login: 'x' } }],
      ['profile with odd login', { user: { id: 42, login: '../../etc' } }],
      ['emails not a list', { emails: { message: 'Not Found' } }],
    ])('refuses (upstream): %s', async (_label, script) => {
      const { fetchImpl } = fakeGithub(script as Script);
      const err = await fetchVerifiedGithubIdentity(params, fetchImpl).catch((e) => e);
      expect(err).toBeInstanceOf(GithubLoginError);
      expect(err.failure).toBe('upstream');
    });

    it('gives up on a GitHub that does not answer (timeout)', async () => {
      const hanging = jest.fn(
        (_url: string, init: RequestInit = {}) =>
          new Promise<Response>((_resolve, reject) =>
            init.signal?.addEventListener('abort', () => reject(init.signal!.reason)),
          ),
      );
      const started = Date.now();
      const err = await fetchVerifiedGithubIdentity(params, hanging, 200).catch((e) => e);
      expect(err).toBeInstanceOf(GithubLoginError);
      expect(err.failure).toBe('upstream');
      expect(Date.now() - started).toBeLessThan(2000);
    });

    it('truncates long names and drops non-https avatars', async () => {
      const { fetchImpl } = fakeGithub({
        user: { id: 9, login: 'longname', name: 'N'.repeat(300), avatar_url: 'javascript:alert(1)' },
      });
      const id = await fetchVerifiedGithubIdentity(params, fetchImpl);
      expect(id.name).toHaveLength(100);
      expect(id.avatarUrl).toBeNull();
    });

    it('never yields the retired mock address unless GitHub verified it (callers block it too)', async () => {
      const { fetchImpl } = fakeGithub({ emails: [{ email: GITHUB_MOCK_EMAIL, primary: true, verified: true }] });
      await expect(fetchVerifiedGithubIdentity(params, fetchImpl)).resolves.toMatchObject({ email: GITHUB_MOCK_EMAIL });
    });
  });
});

describe('logSafe (untrusted text in log lines)', () => {
  it('cannot forge extra log lines or inject terminal control sequences', () => {
    const out = logSafe('access_denied\n[Nest] 1 - LOG forged entry\r\u001b[31mred');
    expect(out).not.toMatch(/[\r\n\u001b]/);
    expect(out.length).toBeLessThanOrEqual(64);
    expect(out.startsWith('access_denied?')).toBe(true);
  });

  it('keeps ordinary OAuth error codes readable and handles non-strings', () => {
    expect(logSafe('access_denied')).toBe('access_denied');
    expect(logSafe(['a', 'b'])).toBe('a?b');
    expect(logSafe('x'.repeat(500), 10)).toBe('xxxxxxxxxx');
  });
});

describe('reserved mock addresses (hotfix 855565a)', () => {
  it('the local mock does not sign in as the retired account', () => {
    expect(GITHUB_MOCK_EMAIL).not.toBe(RETIRED_GITHUB_MOCK_EMAIL);
    expect(GITHUB_MOCK_EMAIL.endsWith('.invalid')).toBe(true);
  });
  it.each([
    [RETIRED_GITHUB_MOCK_EMAIL, true, true],
    ['  GitHub.Developer@SkyNode.DEV ', true, true],
    [GITHUB_MOCK_EMAIL, false, true],
    [GITHUB_MOCK_EMAIL.toUpperCase(), false, true],
    ['someone@example.test', false, false],
    ['github.developer@skynode.dev.evil.test', false, false],
    [undefined, false, false],
    [42, false, false],
  ])('%j: retired=%s reserved=%s', (email, retired, reserved) => {
    expect(isRetiredGithubMockEmail(email)).toBe(retired);
    expect(isReservedGithubMockEmail(email)).toBe(reserved);
  });
});
