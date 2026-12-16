/**
 * SMTP settings for outgoing e-mail. Every common provider (Resend, Postmark, SendGrid, Mailgun,
 * Amazon SES, Brevo, Zoho, Google Workspace, ...) offers SMTP, so the provider is chosen with
 * environment variables only:
 *
 *   SMTP_HOST         server name; unset = e-mail is not sent
 *   SMTP_PORT         default 587 (STARTTLS); 465 = TLS from the start
 *   SMTP_SECURE       true/false; default true only for port 465
 *   SMTP_REQUIRE_TLS  true/false; default true (refuse to send unencrypted) unless SMTP_HOST is
 *                     this machine (local test servers such as Mailpit)
 *   SMTP_USER, SMTP_PASS   both or neither
 *   MAIL_FROM         required, e.g. "SkyNode Cloud <no-reply@example.com>"; the domain must be
 *                     verified with the provider
 */
export interface SmtpSettings {
  host: string;
  port: number;
  secure: boolean;
  requireTLS: boolean;
  auth?: { user: string; pass: string };
  from: string;
}

export type SmtpConfigResult =
  | { status: 'disabled' }
  | { status: 'invalid'; problems: string[] }
  | { status: 'ok'; settings: SmtpSettings };

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

function flag(raw: string | undefined): boolean | undefined | 'invalid' {
  const v = raw?.trim().toLowerCase();
  if (!v) return undefined;
  if (v === 'true') return true;
  if (v === 'false') return false;
  return 'invalid';
}

/** `address@domain` alone or inside `Name <address@domain>`. */
function looksLikeSender(from: string): boolean {
  const inner = /<([^<>]+)>\s*$/.exec(from)?.[1] ?? from;
  return /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(inner.trim()) && !/[\r\n]/.test(from);
}

export function resolveSmtpSettings(env: Record<string, string | undefined>): SmtpConfigResult {
  const host = env.SMTP_HOST?.trim();
  if (!host) return { status: 'disabled' };

  const problems: string[] = [];

  let port = 587;
  const rawPort = env.SMTP_PORT?.trim();
  if (rawPort) {
    if (/^\d+$/.test(rawPort) && Number(rawPort) >= 1 && Number(rawPort) <= 65535) port = Number(rawPort);
    else problems.push('SMTP_PORT must be a port number');
  }

  const secureFlag = flag(env.SMTP_SECURE);
  if (secureFlag === 'invalid') problems.push('SMTP_SECURE must be true or false');
  const secure = secureFlag === true || (secureFlag === undefined && port === 465);

  const requireTlsFlag = flag(env.SMTP_REQUIRE_TLS);
  if (requireTlsFlag === 'invalid') problems.push('SMTP_REQUIRE_TLS must be true or false');
  const requireTLS =
    requireTlsFlag === true || (requireTlsFlag === undefined && !LOOPBACK_HOSTS.has(host.toLowerCase()));

  const user = env.SMTP_USER?.trim();
  const pass = env.SMTP_PASS;
  if (Boolean(user) !== Boolean(pass)) problems.push('SMTP_USER and SMTP_PASS must be set together');

  const from = env.MAIL_FROM?.trim();
  if (!from) problems.push('MAIL_FROM is required when SMTP_HOST is set');
  else if (!looksLikeSender(from)) problems.push('MAIL_FROM must be an address like "Name <no-reply@example.com>"');

  if (problems.length > 0) return { status: 'invalid', problems };
  return {
    status: 'ok',
    settings: {
      host,
      port,
      secure,
      requireTLS: secure ? false : requireTLS,
      ...(user && pass ? { auth: { user, pass } } : {}),
      from: from!,
    },
  };
}

/** Escapes text for HTML e-mail bodies (names chosen by users, links). */
export function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
