import { Logger } from '@nestjs/common';
import { MailService } from './mail.service';

/** C3: e-mail bodies contain one-time secrets and must never reach the log by accident. */
describe('MailService logging', () => {
  const TOKEN = 'f'.repeat(64);
  let logged: string[];

  beforeEach(() => {
    logged = [];
    for (const level of ['log', 'debug', 'warn', 'error', 'verbose'] as const) {
      jest.spyOn(Logger.prototype, level).mockImplementation((...args: unknown[]) => {
        logged.push(args.map(String).join(" "));
      });
    }
  });
  afterEach(() => jest.restoreAllMocks());

  const serviceWith = (env: Record<string, string | undefined>) =>
    new MailService({ get: (key: string, def?: string) => (key in env ? env[key] : def) } as any);

  it.each([
    ['NODE_ENV unset', {}],
    ['NODE_ENV=test', { NODE_ENV: 'test', AUTH_EXPOSE_DEV_TOKENS: 'true' }],
    ['NODE_ENV=production', { NODE_ENV: 'production', AUTH_EXPOSE_DEV_TOKENS: 'true', API_URL: 'http://localhost:4000' }],
    ['development without AUTH_EXPOSE_DEV_TOKENS', { NODE_ENV: 'development', API_URL: 'http://localhost:4000' }],
    ['development + flag on a public API_URL', { NODE_ENV: 'development', AUTH_EXPOSE_DEV_TOKENS: 'true', API_URL: 'https://api.example.com' }],
  ])('%s: neither the token nor the recipient is logged', async (_label, env) => {
    const mail = serviceWith(env);
    await mail.sendPasswordResetEmail('victim@example.com', TOKEN);
    await mail.sendVerificationEmail('victim@example.com', TOKEN);
    await mail.sendMagicLinkEmail('victim@example.com', `http://localhost:3000/auth/magic-link?token=${TOKEN}`, '123456');

    const all = logged.join('\n');
    expect(all).not.toContain(TOKEN);
    expect(all).not.toContain('123456');
    expect(all).not.toContain('victim@example.com');
    expect(all).toContain('was not sent');
  });

  it('explicit local development prints the message (dev convenience)', async () => {
    const mail = serviceWith({ NODE_ENV: 'development', AUTH_EXPOSE_DEV_TOKENS: 'true', API_URL: 'http://localhost:4000' });
    await mail.sendPasswordResetEmail('dev@example.com', TOKEN);
    expect(logged.join('\n')).toContain(TOKEN);
  });
});
