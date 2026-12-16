import type { ThrottlerModuleOptions } from '@nestjs/throttler';

/**
 * Rate limiting and client addresses.
 *
 * Every request is counted per client IP and per route by two throttlers:
 *  - `short`: 10 requests per second (routes may override it, e.g. `@Throttle({ short: ... })`
 *    on sign-in routes),
 *  - `long`: RATE_LIMIT_MAX requests per RATE_LIMIT_TTL seconds (default 100 per 60 s).
 * `@Throttle` overrides must name one of these throttlers; any other name is ignored by
 * @nestjs/throttler (see rate-limit.config.spec.ts, which checks every controller).
 *
 * The client IP is `req.ip`, so behind a reverse proxy Express must be told how many proxy hops
 * to trust (`trust proxy`), otherwise every request appears to come from the proxy and all
 * clients share one counter.
 */
export const THROTTLER_NAMES = ['short', 'long'] as const;
export type ThrottlerName = (typeof THROTTLER_NAMES)[number];

const DEFAULT_LONG_TTL_SECONDS = 60;
const DEFAULT_LONG_LIMIT = 100;

function wholeNumber(raw: string | undefined, min: number, max: number): number | undefined {
  const value = raw?.trim();
  if (!value || !/^\d+$/.test(value)) return undefined;
  const n = Number(value);
  return n >= min && n <= max ? n : undefined;
}

export function throttlerOptions(env: NodeJS.ProcessEnv = process.env): ThrottlerModuleOptions {
  const ttlSeconds = wholeNumber(env.RATE_LIMIT_TTL, 1, 3600) ?? DEFAULT_LONG_TTL_SECONDS;
  const limit = wholeNumber(env.RATE_LIMIT_MAX, 1, 100_000) ?? DEFAULT_LONG_LIMIT;
  return [
    { name: 'short', ttl: 1000, limit: 10 },
    { name: 'long', ttl: ttlSeconds * 1000, limit },
  ];
}

export interface TrustProxySetting {
  /** Value for Express `trust proxy`: number of proxy hops to trust, or false. */
  value: number | false;
  /** Why this value was chosen (for the startup log). */
  reason: string;
  /** Set when TRUST_PROXY held a value that was not accepted. */
  warning?: string;
}

/**
 * TRUST_PROXY = number of reverse proxies in front of the API that append to X-Forwarded-For
 * (0-5), or "false". Unset: 1 on Render (which sets RENDER=true; its load balancer is one hop),
 * otherwise false. "true" (trust every hop) is refused because any client could then choose its
 * own address by sending X-Forwarded-For.
 */
export function resolveTrustProxy(env: NodeJS.ProcessEnv = process.env): TrustProxySetting {
  const fallback: TrustProxySetting =
    env.RENDER === 'true'
      ? { value: 1, reason: 'Render detected (RENDER=true): trusting its load balancer (1 hop)' }
      : { value: false, reason: 'no proxy configured (TRUST_PROXY unset)' };

  const raw = env.TRUST_PROXY?.trim();
  if (!raw) return fallback;
  if (raw.toLowerCase() === 'false') return { value: false, reason: 'TRUST_PROXY=false' };
  const hops = wholeNumber(raw, 0, 5);
  if (hops !== undefined) {
    return hops === 0
      ? { value: false, reason: 'TRUST_PROXY=0' }
      : { value: hops, reason: `TRUST_PROXY=${hops} (trusting ${hops} proxy hop${hops === 1 ? '' : 's'})` };
  }
  return {
    ...fallback,
    warning: `TRUST_PROXY must be a number of proxy hops (0-5) or "false"; ignoring the configured value`,
  };
}
