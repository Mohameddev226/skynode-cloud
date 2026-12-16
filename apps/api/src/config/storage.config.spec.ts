import { endpointHostPort, resolveS3Settings } from './storage.config';

describe('resolveS3Settings', () => {
  const r2 = {
    NODE_ENV: 'production',
    S3_ENDPOINT: 'https://acct123.r2.cloudflarestorage.com',
    S3_ACCESS_KEY_ID: 'key-id',
    S3_SECRET_ACCESS_KEY: 'secret',
  };

  it('Cloudflare R2: region auto, path-style', () => {
    expect(resolveS3Settings(r2)).toEqual({
      status: 'ok',
      settings: {
        endpoint: 'https://acct123.r2.cloudflarestorage.com',
        region: 'auto',
        accessKeyId: 'key-id',
        secretAccessKey: 'secret',
        forcePathStyle: true,
        source: 'S3_*',
      },
    });
  });

  it('Amazon S3 / Backblaze B2: explicit region, virtual-hosted style when asked', () => {
    const res = resolveS3Settings({
      ...r2,
      S3_ENDPOINT: 'https://s3.eu-central-003.backblazeb2.com',
      S3_REGION: 'eu-central-003',
      S3_FORCE_PATH_STYLE: 'false',
    });
    expect(res).toMatchObject({ status: 'ok', settings: { region: 'eu-central-003', forcePathStyle: false } });
    expect(resolveS3Settings({ ...r2, S3_ENDPOINT: 'https://s3.amazonaws.com' })).toMatchObject({
      settings: { region: 'us-east-1' },
    });
  });

  it('S3_ENDPOINT takes precedence over MINIO_*', () => {
    expect(resolveS3Settings({ ...r2, MINIO_ENDPOINT: 'minio.internal' })).toMatchObject({ settings: { source: 'S3_*' } });
  });

  it.each([
    [{ S3_ENDPOINT: 'not a url' }, /S3_ENDPOINT must be a URL/],
    [{ S3_ENDPOINT: 'ftp://files.example.com' }, /https/],
    [{ S3_ENDPOINT: 'https://user:pw@acct.r2.cloudflarestorage.com' }, /must not contain credentials/],
    [{ S3_ENDPOINT: 'https://acct.r2.cloudflarestorage.com/my-bucket' }, /must not contain a path/],
    [{ S3_ACCESS_KEY_ID: '' }, /are required/],
    [{ S3_SECRET_ACCESS_KEY: ' ' }, /are required/],
    [{ S3_FORCE_PATH_STYLE: 'yes' }, /S3_FORCE_PATH_STYLE/],
  ])('reports invalid S3 settings %p', (override, problem) => {
    const res = resolveS3Settings({ ...r2, ...override });
    expect(res.status).toBe('invalid');
    expect((res as { problems: string[] }).problems.join('; ')).toMatch(problem);
  });

  it('a shared deployment without settings has storage off (no localhost fallback)', () => {
    expect(resolveS3Settings({ NODE_ENV: 'production' })).toEqual({ status: 'disabled' });
    expect(resolveS3Settings({})).toEqual({ status: 'disabled' });
  });

  it('local development without settings uses the docker-compose MinIO, as before', () => {
    expect(resolveS3Settings({ NODE_ENV: 'development' })).toEqual({
      status: 'ok',
      settings: {
        endpoint: 'http://localhost:9000',
        region: 'us-east-1',
        accessKeyId: 'minioadmin',
        secretAccessKey: 'minioadmin',
        forcePathStyle: true,
        source: 'local development default',
      },
    });
  });

  it('MINIO_* variables still work', () => {
    expect(
      resolveS3Settings({
        NODE_ENV: 'production',
        MINIO_ENDPOINT: 'minio.internal',
        MINIO_PORT: '9443',
        MINIO_USE_SSL: 'true',
        MINIO_ACCESS_KEY: 'prod-access',
        MINIO_SECRET_KEY: 'prod-secret-value',
      }),
    ).toMatchObject({ status: 'ok', settings: { endpoint: 'https://minio.internal:9443', source: 'MINIO_*' } });
  });

  it.each([
    [{}],
    [{ MINIO_ACCESS_KEY: 'minioadmin', MINIO_SECRET_KEY: 'minioadmin' }],
    [{ MINIO_ACCESS_KEY: 'skynode_minio_admin', MINIO_SECRET_KEY: 'skynode_minio_dev_password' }],
  ])('a shared deployment refuses missing or example MinIO credentials %p', (creds) => {
    const res = resolveS3Settings({ NODE_ENV: 'production', MINIO_ENDPOINT: 'minio.internal', ...creds });
    expect(res).toMatchObject({ status: 'invalid', problems: [expect.stringMatching(/example value/)] });
  });

  it.each([['abc'], ['0'], ['70000']])('refuses MINIO_PORT=%p', (port) => {
    expect(resolveS3Settings({ NODE_ENV: 'development', MINIO_PORT: port }).status).toBe('invalid');
  });
});

describe('endpointHostPort', () => {
  it.each([
    ['https://acct.r2.cloudflarestorage.com', 'acct.r2.cloudflarestorage.com', 443],
    ['http://localhost:9000', 'localhost', 9000],
    ['http://minio.internal', 'minio.internal', 80],
    ['https://[::1]:9443', '::1', 9443],
  ])('%s -> %s:%d', (endpoint, host, port) => {
    expect(endpointHostPort(endpoint)).toEqual({ host, port });
  });
});
