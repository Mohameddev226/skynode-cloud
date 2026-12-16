import { csrfOriginGuard, normalizeOrigin } from './csrf-origin.middleware';

/** Stage 5 — CSRF on the platform session cookie (SameSite=None in production). */
describe('csrfOriginGuard', () => {
  const guard = csrfOriginGuard(['https://skynodcloud.netlify.app', ' http://localhost:3000 ', 'https://api.example.com/']);
  const run = (method: string, headers: Record<string, string>) => {
    const res: any = { statusCode: 200, body: undefined };
    res.status = jest.fn((code: number) => { res.statusCode = code; return res; });
    res.json = jest.fn((body: unknown) => { res.body = body; return res; });
    const next = jest.fn();
    guard({ method, headers, originalUrl: '/api/v1/x' } as any, res, next);
    return { allowed: next.mock.calls.length === 1, status: res.statusCode, body: res.body };
  };
  const COOKIE = { cookie: 'theme=dark; skynode_session=abc123' };

  it.each(['POST', 'PUT', 'PATCH', 'DELETE'])('%s with the session cookie from a foreign site is refused', (method) => {
    expect(run(method, { ...COOKIE, origin: 'https://evil.example' })).toMatchObject({ allowed: false, status: 403 });
  });

  it.each([
    ['an opaque "null" origin (sandboxed iframe, data: URL)', { origin: 'null' }],
    ['a look-alike origin', { origin: 'https://skynodcloud.netlify.app.evil.example' }],
    ['another port of a trusted host', { origin: 'http://localhost:3001' }],
    ['http instead of https', { origin: 'http://skynodcloud.netlify.app' }],
    ['no Origin but Sec-Fetch-Site: cross-site', { 'sec-fetch-site': 'cross-site' }],
  ])('refuses %s', (_label, headers) => {
    expect(run('POST', { ...COOKIE, ...headers })).toMatchObject({ allowed: false, status: 403 });
  });

  it.each([
    ['the dashboard origin', { origin: 'https://skynodcloud.netlify.app' }],
    ['a trusted origin in other letter case', { origin: 'HTTPS://SkyNodCloud.Netlify.App' }],
    ['the API itself (Swagger UI)', { origin: 'https://api.example.com' }],
    ['the local dashboard', { origin: 'http://localhost:3000' }],
    ['a non-browser client (no Origin, no Sec-Fetch-Site)', {}],
    ['a same-site request without Origin', { 'sec-fetch-site': 'same-site' }],
  ])('allows %s', (_label, headers) => {
    expect(run('POST', { ...COOKIE, ...headers }).allowed).toBe(true);
  });

  it.each(['GET', 'HEAD', 'OPTIONS'])('never blocks safe method %s', (method) => {
    expect(run(method, { ...COOKIE, origin: 'https://evil.example' }).allowed).toBe(true);
  });

  it('does not affect requests without the session cookie (API keys, bearer tokens)', () => {
    expect(run('POST', { origin: 'https://evil.example', authorization: 'Bearer x' }).allowed).toBe(true);
    expect(run('POST', { origin: 'https://evil.example', cookie: 'other_skynode_session=1' }).allowed).toBe(true);
  });

  it('answers in the API error format', () => {
    expect(run('POST', { ...COOKIE, origin: 'https://evil.example' }).body).toMatchObject({
      success: false,
      statusCode: 403,
      message: 'Cross-site request refused',
    });
  });

  it('normalizeOrigin keeps scheme + host + port only', () => {
    expect(normalizeOrigin('https://A.example.com:8443/path?q=1')).toBe('https://a.example.com:8443');
    expect(normalizeOrigin('null')).toBeNull();
    expect(normalizeOrigin('javascript:alert(1)')).toBeNull();
  });
});
