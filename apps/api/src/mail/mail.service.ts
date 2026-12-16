import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { devAuthTokensExposedByConfig } from '../common/utils/dev-mode.util';
import { isSharedDeployment } from '../config/secret-safety';
import { SmtpSettings, escapeHtml, resolveSmtpSettings } from './smtp.config';

export interface SendMailOptions {
  to: string;
  subject: string;
  html: string;
  text?: string;
}

/** The part of a nodemailer transporter that is used here. */
export interface MailTransporter {
  sendMail(message: {
    from: string;
    to: string;
    subject: string;
    html: string;
    text?: string;
  }): Promise<unknown>;
}

/** Creates the SMTP transporter; replaced in tests. */
export type MailTransportFactory = (settings: SmtpSettings) => MailTransporter;
export const MAIL_TRANSPORT_FACTORY = Symbol('MAIL_TRANSPORT_FACTORY');

/** Options passed to nodemailer.createTransport (exported for tests). */
export function smtpTransportOptions(settings: SmtpSettings): Record<string, unknown> {
  return {
    host: settings.host,
    port: settings.port,
    secure: settings.secure,
    requireTLS: settings.requireTLS,
    ...(settings.auth ? { auth: settings.auth } : {}),
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 20_000,
    tls: { minVersion: 'TLSv1.2' },
  };
}

/** nodemailer is loaded only when SMTP is configured. */
export const nodemailerTransportFactory: MailTransportFactory = (settings) => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const nodemailer = require('nodemailer') as {
    createTransport(options: Record<string, unknown>): MailTransporter;
  };
  return nodemailer.createTransport(smtpTransportOptions(settings));
};

/** Error without the recipient or the provider's message (those can contain the address). */
export class MailNotSentError extends Error {
  constructor(subject: string, reason: string) {
    super(`"${subject}" was not sent (${reason})`);
    this.name = 'MailNotSentError';
  }
}

@Injectable()
export class MailService {
  private readonly logger = new Logger(MailService.name);
  /**
   * Mail bodies carry one-time secrets (reset links, verification links, sign-in codes).
   * They are printed only in explicitly configured local development; see devAuthTokensExposed.
   */
  private readonly printBodies: boolean;
  private readonly transporter?: MailTransporter;
  private readonly from?: string;

  constructor(
    private readonly config: ConfigService,
    @Optional() @Inject(MAIL_TRANSPORT_FACTORY) transportFactory?: MailTransportFactory,
  ) {
    this.printBodies = devAuthTokensExposedByConfig(config);

    const smtp = resolveSmtpSettings({
      SMTP_HOST: config.get<string>('SMTP_HOST'),
      SMTP_PORT: config.get<string>('SMTP_PORT'),
      SMTP_SECURE: config.get<string>('SMTP_SECURE'),
      SMTP_REQUIRE_TLS: config.get<string>('SMTP_REQUIRE_TLS'),
      SMTP_USER: config.get<string>('SMTP_USER'),
      SMTP_PASS: config.get<string>('SMTP_PASS'),
      MAIL_FROM: config.get<string>('MAIL_FROM'),
    });

    if (smtp.status === 'ok') {
      this.transporter = (transportFactory ?? nodemailerTransportFactory)(smtp.settings);
      this.from = smtp.settings.from;
      const security = smtp.settings.secure
        ? 'TLS'
        : smtp.settings.requireTLS
          ? 'STARTTLS required'
          : 'unencrypted allowed';
      this.logger.log(`Mail: sending through SMTP server ${smtp.settings.host}:${smtp.settings.port} (${security})`);
    } else if (smtp.status === 'invalid') {
      this.logger.error(`Mail: SMTP settings are invalid, e-mail is NOT sent: ${smtp.problems.join('; ')}`);
    } else if (isSharedDeployment({ NODE_ENV: config.get<string>('NODE_ENV') })) {
      this.logger.warn(
        'Mail: SMTP_HOST is not set, e-mail (verification, password reset, invitations, sign-in links) is NOT sent',
      );
    }
  }

  /** True when an SMTP server is configured. */
  get canSend(): boolean {
    return Boolean(this.transporter);
  }

  async send(input: SendMailOptions): Promise<void> {
    // Subjects can contain names chosen by users (tenant invitations): one line only.
    const options = { ...input, subject: input.subject.replace(/[\r\n]+/g, ' ').slice(0, 200) };
    if (this.printBodies) {
      this.logger.log(`[DEV MAIL] To: ${options.to}`);
      this.logger.log(`[DEV MAIL] Subject: ${options.subject}`);
      this.logger.debug(`[DEV MAIL] Body:\n${options.text ?? options.html}`);
    }

    if (!this.transporter || !this.from) {
      if (!this.printBodies) {
        // Never log the recipient or the body: the body contains one-time secrets.
        this.logger.warn(`Mail transport not configured — "${options.subject}" was not sent`);
      }
      return;
    }

    try {
      await this.transporter.sendMail({
        from: this.from,
        to: options.to,
        subject: options.subject,
        html: options.html,
        text: options.text,
      });
    } catch (err) {
      const e = err as { code?: unknown; responseCode?: unknown } | undefined;
      const reason =
        typeof e?.responseCode === 'number'
          ? `SMTP ${e.responseCode}`
          : typeof e?.code === 'string' && /^[A-Z_]{2,32}$/.test(e.code)
            ? e.code
            : 'error';
      // The provider's message and the error object can contain the recipient: not logged.
      this.logger.error(`Mail "${options.subject}" could not be sent (${reason})`);
      throw new MailNotSentError(options.subject, reason);
    }
  }

  private dashboardUrl(): string {
    return String(this.config.get('DASHBOARD_URL', 'http://localhost:3000')).replace(/\/+$/, '');
  }

  async sendVerificationEmail(email: string, token: string): Promise<void> {
    const verifyUrl = `${this.dashboardUrl()}/verify-email?token=${encodeURIComponent(token)}`;

    await this.send({
      to: email,
      subject: 'Verify your SkyNode Cloud email',
      html: `
        <h2>Welcome to SkyNode Cloud</h2>
        <p>Click the link below to verify your email address:</p>
        <p><a href="${escapeHtml(verifyUrl)}">${escapeHtml(verifyUrl)}</a></p>
        <p>This link expires in 24 hours.</p>
      `,
      text: `Verify your email: ${verifyUrl}\nThis link expires in 24 hours.`,
    });
  }

  async sendPasswordResetEmail(email: string, token: string): Promise<void> {
    const resetUrl = `${this.dashboardUrl()}/reset-password?token=${encodeURIComponent(token)}`;

    await this.send({
      to: email,
      subject: 'Reset your SkyNode Cloud password',
      html: `
        <h2>Password Reset</h2>
        <p>Click the link below to reset your password:</p>
        <p><a href="${escapeHtml(resetUrl)}">${escapeHtml(resetUrl)}</a></p>
        <p>This link expires in 1 hour. If you didn't request this, ignore this email.</p>
      `,
      text: `Reset your password: ${resetUrl}\nThis link expires in 1 hour. If you didn't request this, ignore this email.`,
    });
  }

  async sendMagicLinkEmail(email: string, magicUrl: string, otpCode: string): Promise<void> {
    await this.send({
      to: email,
      subject: 'Your SkyNode Sign-In Link & Code',
      html: `
        <h2>Sign in without a password</h2>
        <p>Click the magic link below to sign in, or enter your 6-digit one-time code:</p>
        <p><a href="${escapeHtml(magicUrl)}">${escapeHtml(magicUrl)}</a></p>
        <p><strong>One-Time Code:</strong> <code>${escapeHtml(otpCode)}</code></p>
        <p>This link and code expire in 15 minutes.</p>
      `,
      text: `Sign in link: ${magicUrl}\nOne-time code: ${otpCode}\nExpires in 15 minutes.`,
    });
  }
}
