import { Logger } from '@nestjs/common';
import { escapeHtml, resolveSmtpSettings } from './smtp.config';
import { MailNotSentError, MailService, MailTransporter, smtpTransportOptions } from './mail.service';

describe('resolveSmtpSettings', () => {
  const base = { SMTP_HOST: 'smtp.example.com', MAIL_FROM: 'SkyNode <no-reply@example.com>' };

  it('is disabled without SMTP_HOST', () => {
    expect(resolveSmtpSettings({})).toEqual({ status: 'disabled' });
    expect(resolveSmtpSettings({ SMTP_HOST: '  ', MAIL_FROM: 'a@b.co' })).toEqual({ status: 'disabled' });
  });

  it('defaults to port 587 with STARTTLS required', () => {
    expect(resolveSmtpSettings(base)).toEqual({
      status: 'ok',
      settings: { host: 'smtp.example.com', port: 587, secure: false, requireTLS: true, from: base.MAIL_FROM },
    });
  });

  it('uses TLS from the start on port 465', () => {
    expect(resolveSmtpSettings({ ...base, SMTP_PORT: '465' })).toMatchObject({
      status: 'ok',
      settings: { port: 465, secure: true, requireTLS: false },
    });
  });

  it('passes credentials when both are set', () => {
    expect(resolveSmtpSettings({ ...base, SMTP_USER: 'resend', SMTP_PASS: 're_secret' })).toMatchObject({
      status: 'ok',
      settings: { auth: { user: 'resend', pass: 're_secret' } },
    });
  });

  it('allows unencrypted SMTP by default only for a server on this machine', () => {
    expect(resolveSmtpSettings({ ...base, SMTP_HOST: 'localhost', SMTP_PORT: '1025' })).toMatchObject({
      settings: { requireTLS: false },
    });
    expect(resolveSmtpSettings({ ...base, SMTP_HOST: 'mail.internal' })).toMatchObject({ settings: { requireTLS: true } });
    expect(resolveSmtpSettings({ ...base, SMTP_REQUIRE_TLS: 'false' })).toMatchObject({ settings: { requireTLS: false } });
  });

  it.each([
    [{ SMTP_PORT: 'abc' }, /SMTP_PORT/],
    [{ SMTP_PORT: '70000' }, /SMTP_PORT/],
    [{ SMTP_SECURE: 'yes' }, /SMTP_SECURE/],
    [{ SMTP_REQUIRE_TLS: '1' }, /SMTP_REQUIRE_TLS/],
    [{ SMTP_USER: 'only-user' }, /SMTP_USER and SMTP_PASS/],
    [{ SMTP_PASS: 'only-pass' }, /SMTP_USER and SMTP_PASS/],
    [{ MAIL_FROM: '' }, /MAIL_FROM is required/],
    [{ MAIL_FROM: 'not an address' }, /MAIL_FROM must be/],
    [{ MAIL_FROM: 'a@example.com\r\nBcc: x@evil.test' }, /MAIL_FROM must be/],
  ])('reports invalid settings %p', (override, problem) => {
    const res = resolveSmtpSettings({ ...base, ...override });
    expect(res.status).toBe('invalid');
    expect((res as { problems: string[] }).problems.join('; ')).toMatch(problem);
  });

  it('accepts plain and named sender addresses', () => {
    expect(resolveSmtpSettings({ ...base, MAIL_FROM: 'no-reply@example.com' }).status).toBe('ok');
    expect(resolveSmtpSettings({ ...base, MAIL_FROM: '"SkyNode Cloud" <no-reply@mail.example.com>' }).status).toBe('ok');
  });
});

describe('escapeHtml', () => {
  it('escapes markup and quotes', () => {
    expect(escapeHtml(`<img src=x onerror="alert('x')">&`)).toBe(
      '&lt;img src=x onerror=&quot;alert(&#39;x&#39;)&quot;&gt;&amp;',
    );
    expect(escapeHtml(undefined)).toBe('');
  });
});

describe('MailService with SMTP', () => {
  const TOKEN = 'a'.repeat(64);
  let logged: string[];

  beforeEach(() => {
    logged = [];
    for (const level of ['log', 'debug', 'warn', 'error', 'verbose'] as const) {
      jest.spyOn(Logger.prototype, level).mockImplementation((...args: unknown[]) => {
        logged.push(args.map(String).join(' '));
      });
    }
  });
  afterEach(() => jest.restoreAllMocks());

  const config = (env: Record<string, string | undefined>) =>
    ({ get: (key: string, def?: string) => (key in env ? env[key] : def) }) as any;
  const smtpEnv = {
    NODE_ENV: 'production',
    DASHBOARD_URL: 'https://dash.example.com/',
    SMTP_HOST: 'smtp.example.com',
    SMTP_PORT: '587',
    SMTP_USER: 'apikey',
    SMTP_PASS: 'smtp-password-value',
    MAIL_FROM: 'SkyNode Cloud <no-reply@example.com>',
  };

  function serviceWithTransport(env: Record<string, string | undefined>, sendMail: MailTransporter['sendMail']) {
    const factory = jest.fn(() => ({ sendMail }));
    return { mail: new MailService(config(env), factory), factory };
  }

  it('sends through the configured server with the configured sender', async () => {
    const sendMail = jest.fn().mockResolvedValue({ messageId: '<1@x>' });
    const { mail, factory } = serviceWithTransport(smtpEnv, sendMail);
    expect(mail.canSend).toBe(true);
    expect(factory).toHaveBeenCalledWith(
      expect.objectContaining({ host: 'smtp.example.com', port: 587, requireTLS: true, auth: { user: 'apikey', pass: 'smtp-password-value' } }),
    );

    await mail.sendPasswordResetEmail('user@example.com', TOKEN);
    expect(sendMail).toHaveBeenCalledWith(
      expect.objectContaining({
        from: 'SkyNode Cloud <no-reply@example.com>',
        to: 'user@example.com',
        subject: 'Reset your SkyNode Cloud password',
      }),
    );
    const message = sendMail.mock.calls[0][0];
    expect(message.text).toContain(`https://dash.example.com/reset-password?token=${TOKEN}`);
    expect(message.html).toContain(`href="https://dash.example.com/reset-password?token=${TOKEN}"`);

    const all = logged.join('\n');
    expect(all).toContain('Mail: sending through SMTP server smtp.example.com:587 (STARTTLS required)');
    expect(all).not.toContain('smtp-password-value');
    expect(all).not.toContain(TOKEN);
    expect(all).not.toContain('user@example.com');
  });

  it('verification links point at the dashboard /verify-email page', async () => {
    const sendMail = jest.fn().mockResolvedValue({});
    const { mail } = serviceWithTransport(smtpEnv, sendMail);
    await mail.sendVerificationEmail('user@example.com', TOKEN);
    expect(sendMail.mock.calls[0][0].text).toContain(`https://dash.example.com/verify-email?token=${TOKEN}`);
  });

  it('a failed delivery is reported without the recipient or the provider message', async () => {
    const providerError = Object.assign(new Error("Can't send mail - all recipients were rejected: 550 <user@example.com>"), {
      responseCode: 550,
      code: 'EENVELOPE',
    });
    const { mail } = serviceWithTransport(smtpEnv, jest.fn().mockRejectedValue(providerError));

    const err = await mail.sendVerificationEmail('user@example.com', TOKEN).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MailNotSentError);
    expect((err as Error).message).toBe('"Verify your SkyNode Cloud email" was not sent (SMTP 550)');
    const all = logged.join('\n');
    expect(all).toContain('could not be sent (SMTP 550)');
    expect(all).not.toContain('user@example.com');
    expect(all).not.toContain(TOKEN);
  });

  it('keeps user-chosen subjects on one line', async () => {
    const sendMail = jest.fn().mockResolvedValue({});
    const { mail } = serviceWithTransport(smtpEnv, sendMail);
    await mail.send({ to: 'u@example.com', subject: 'Invitation to join Evil\r\nBcc: x@evil.test', html: '<p>x</p>' });
    expect(sendMail.mock.calls[0][0].subject).toBe('Invitation to join Evil Bcc: x@evil.test');
  });

  it('invalid settings: logs the problem (no values) and sends nothing', async () => {
    const factory = jest.fn();
    const mail = new MailService(config({ ...smtpEnv, SMTP_USER: undefined }), factory);
    expect(factory).not.toHaveBeenCalled();
    expect(mail.canSend).toBe(false);
    await mail.sendPasswordResetEmail('user@example.com', TOKEN);
    const all = logged.join('\n');
    expect(all).toContain('SMTP settings are invalid');
    expect(all).not.toContain('smtp-password-value');
    expect(all).toContain('was not sent');
  });

  it('not configured on a shared deployment: warns at startup', () => {
    new MailService(config({ NODE_ENV: 'production' }));
    expect(logged.join('\n')).toContain('SMTP_HOST is not set');
  });

  it('builds nodemailer options with timeouts and TLS 1.2+', () => {
    expect(
      smtpTransportOptions({ host: 'smtp.example.com', port: 587, secure: false, requireTLS: true, from: 'a@b.co' }),
    ).toEqual({
      host: 'smtp.example.com',
      port: 587,
      secure: false,
      requireTLS: true,
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 20_000,
      tls: { minVersion: 'TLSv1.2' },
    });
  });
});
