import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { devAuthTokensExposedByConfig } from '../common/utils/dev-mode.util';

export interface SendMailOptions {
  to: string;
  subject: string;
  html: string;
  text?: string;
}

@Injectable()
export class MailService {
  private readonly logger = new Logger(MailService.name);
  /**
   * Mail bodies carry one-time secrets (reset links, verification links, sign-in codes).
   * They are printed only in explicitly configured local development; see devAuthTokensExposed.
   */
  private readonly printBodies: boolean;

  constructor(private readonly config: ConfigService) {
    this.printBodies = devAuthTokensExposedByConfig(config);
  }

  async send(options: SendMailOptions): Promise<void> {
    if (this.printBodies) {
      this.logger.log(`[DEV MAIL] To: ${options.to}`);
      this.logger.log(`[DEV MAIL] Subject: ${options.subject}`);
      this.logger.debug(`[DEV MAIL] Body:\n${options.text ?? options.html}`);
      return;
    }

    // No transport is implemented yet (integrate SMTP/SendGrid/SES here). Never log the
    // recipient or the body: the body contains one-time secrets.
    this.logger.warn(`Mail transport not configured — "${options.subject}" was not sent`);
  }

  async sendVerificationEmail(email: string, token: string): Promise<void> {
    const baseUrl = this.config.get('DASHBOARD_URL', 'http://localhost:3000');
    const verifyUrl = `${baseUrl}/verify-email?token=${token}`;

    await this.send({
      to: email,
      subject: 'Verify your SkyNode Cloud email',
      html: `
        <h2>Welcome to SkyNode Cloud</h2>
        <p>Click the link below to verify your email address:</p>
        <p><a href="${verifyUrl}">${verifyUrl}</a></p>
        <p>This link expires in 24 hours.</p>
      `,
      text: `Verify your email: ${verifyUrl}`,
    });
  }

  async sendPasswordResetEmail(email: string, token: string): Promise<void> {
    const baseUrl = this.config.get('DASHBOARD_URL', 'http://localhost:3000');
    const resetUrl = `${baseUrl}/reset-password?token=${token}`;

    await this.send({
      to: email,
      subject: 'Reset your SkyNode Cloud password',
      html: `
        <h2>Password Reset</h2>
        <p>Click the link below to reset your password:</p>
        <p><a href="${resetUrl}">${resetUrl}</a></p>
        <p>This link expires in 1 hour. If you didn't request this, ignore this email.</p>
      `,
      text: `Reset your password: ${resetUrl}`,
    });
  }

  async sendMagicLinkEmail(email: string, magicUrl: string, otpCode: string): Promise<void> {
    await this.send({
      to: email,
      subject: 'Your SkyNode Sign-In Link & Code',
      html: `
        <h2>Sign in without a password</h2>
        <p>Click the magic link below to sign in, or enter your 6-digit one-time code:</p>
        <p><a href="${magicUrl}">${magicUrl}</a></p>
        <p><strong>One-Time Code:</strong> <code>${otpCode}</code></p>
        <p>This link and code expire in 15 minutes.</p>
      `,
      text: `Sign in link: ${magicUrl}\nOne-time code: ${otpCode}\nExpires in 15 minutes.`,
    });
  }
}
