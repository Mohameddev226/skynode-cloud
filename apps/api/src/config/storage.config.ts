/**
 * S3-compatible file storage (Cloudflare R2, Amazon S3, Backblaze B2, Wasabi, MinIO, ...).
 *
 *   S3_ENDPOINT            https URL of the S3 API, e.g. https://<account>.r2.cloudflarestorage.com
 *   S3_REGION              default "auto" for R2, otherwise "us-east-1"
 *   S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY   required with S3_ENDPOINT
 *   S3_FORCE_PATH_STYLE    true/false, default true (bucket name in the path; works everywhere)
 *
 * The older MINIO_ENDPOINT / MINIO_PORT / MINIO_USE_SSL / MINIO_ACCESS_KEY / MINIO_SECRET_KEY /
 * MINIO_REGION variables still work when S3_ENDPOINT is not set. In local development without
 * any of them the docker-compose MinIO (localhost:9000, minioadmin) is used, as before. On a
 * shared deployment storage is off unless configured, and the MinIO example credentials are
 * refused.
 *
 * Every project bucket is a real bucket named skynode-p-<project ref>-<name>, so the keys need
 * permission to create and delete buckets, and the provider's bucket limit applies (R2 and
 * MinIO: effectively unlimited; Amazon S3: 10,000 by default; Backblaze B2: 100).
 */
export interface S3Settings {
  endpoint: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  forcePathStyle: boolean;
  /** Which variables were used (for the startup log). */
  source: 'S3_*' | 'MINIO_*' | 'local development default';
}

export type S3ConfigResult =
  | { status: 'disabled' }
  | { status: 'invalid'; problems: string[] }
  | { status: 'ok'; settings: S3Settings };

const MINIO_EXAMPLE_SECRETS = new Set(['minioadmin', 'skynode_minio_admin', 'skynode_minio_dev_password']);

function isSharedDeployment(env: Record<string, string | undefined>): boolean {
  return env.NODE_ENV !== 'development' && env.NODE_ENV !== 'test';
}

function flag(raw: string | undefined, fallback: boolean): boolean | 'invalid' {
  const v = raw?.trim().toLowerCase();
  if (!v) return fallback;
  if (v === 'true') return true;
  if (v === 'false') return false;
  return 'invalid';
}

export function resolveS3Settings(env: Record<string, string | undefined>): S3ConfigResult {
  const shared = isSharedDeployment(env);
  const problems: string[] = [];

  const endpointRaw = env.S3_ENDPOINT?.trim();
  if (endpointRaw) {
    let url: URL | undefined;
    try {
      url = new URL(endpointRaw);
    } catch {
      problems.push('S3_ENDPOINT must be a URL such as https://<account>.r2.cloudflarestorage.com');
    }
    if (url) {
      if (url.protocol !== 'https:' && url.protocol !== 'http:') problems.push('S3_ENDPOINT must be an https (or http) URL');
      if (url.username || url.password) problems.push('S3_ENDPOINT must not contain credentials');
      if (url.pathname !== '/' || url.search) problems.push('S3_ENDPOINT must not contain a path (bucket names are added by the API)');
    }
    const accessKeyId = env.S3_ACCESS_KEY_ID?.trim();
    const secretAccessKey = env.S3_SECRET_ACCESS_KEY?.trim();
    if (!accessKeyId || !secretAccessKey) problems.push('S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY are required with S3_ENDPOINT');
    const pathStyle = flag(env.S3_FORCE_PATH_STYLE, true);
    if (pathStyle === 'invalid') problems.push('S3_FORCE_PATH_STYLE must be true or false');
    if (problems.length > 0 || !url) return { status: 'invalid', problems };

    const region = env.S3_REGION?.trim() || (url.hostname.endsWith('.r2.cloudflarestorage.com') ? 'auto' : 'us-east-1');
    return {
      status: 'ok',
      settings: {
        endpoint: url.origin,
        region,
        accessKeyId: accessKeyId!,
        secretAccessKey: secretAccessKey!,
        forcePathStyle: pathStyle as boolean,
        source: 'S3_*',
      },
    };
  }

  const minioHost = env.MINIO_ENDPOINT?.trim();
  if (!minioHost && shared) return { status: 'disabled' };

  const host = minioHost || 'localhost';
  const portRaw = env.MINIO_PORT?.trim() || '9000';
  if (!/^\d+$/.test(portRaw) || Number(portRaw) < 1 || Number(portRaw) > 65535) problems.push('MINIO_PORT must be a port number');
  const useSSL = flag(env.MINIO_USE_SSL, false);
  if (useSSL === 'invalid') problems.push('MINIO_USE_SSL must be true or false');
  const accessKeyId = env.MINIO_ACCESS_KEY?.trim() || 'minioadmin';
  const secretAccessKey = env.MINIO_SECRET_KEY?.trim() || 'minioadmin';
  if (shared && (MINIO_EXAMPLE_SECRETS.has(accessKeyId) || MINIO_EXAMPLE_SECRETS.has(secretAccessKey))) {
    problems.push('MINIO_ACCESS_KEY / MINIO_SECRET_KEY are missing or hold an example value');
  }
  if (problems.length > 0) return { status: 'invalid', problems };

  return {
    status: 'ok',
    settings: {
      endpoint: `${useSSL ? 'https' : 'http'}://${host}:${Number(portRaw)}`,
      region: env.MINIO_REGION?.trim() || 'us-east-1',
      accessKeyId,
      secretAccessKey,
      forcePathStyle: true,
      source: minioHost ? 'MINIO_*' : 'local development default',
    },
  };
}

/** Host and port of the endpoint, for the TCP health check. */
export function endpointHostPort(endpoint: string): { host: string; port: number } {
  const url = new URL(endpoint);
  const port = url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80;
  return { host: url.hostname.replace(/^\[|\]$/g, ''), port };
}
