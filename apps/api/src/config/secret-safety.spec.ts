import { isSharedDeployment, publicExampleSecrets, shortSecrets } from './secret-safety';

describe('secret safety (Stage 5)', () => {
  it('flags the published example values for JWT_SECRET and ENCRYPTION_KEY', () => {
    expect(publicExampleSecrets({ JWT_SECRET: 'CHANGE_ME_TO_A_RANDOM_64_CHAR_STRING', ENCRYPTION_KEY: ' CHANGE_ME_TO_A_RANDOM_64_HEX_CHAR_STRING ' }))
      .toEqual(['JWT_SECRET', 'ENCRYPTION_KEY']);
    expect(publicExampleSecrets({ JWT_SECRET: 'skynode-jwt-secret-change-in-prod' })).toEqual(['JWT_SECRET']);
    expect(publicExampleSecrets({ ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef' })).toEqual(['ENCRYPTION_KEY']);
  });

  it('accepts real secrets', () => {
    const env = { JWT_SECRET: 'q'.repeat(64), ENCRYPTION_KEY: 'ab'.repeat(32) };
    expect(publicExampleSecrets(env)).toEqual([]);
    expect(shortSecrets(env)).toEqual([]);
  });

  it('reports short secrets', () => {
    expect(shortSecrets({ JWT_SECRET: 'short', ENCRYPTION_KEY: 'x'.repeat(40) })).toEqual(['JWT_SECRET']);
  });

  it.each([
    ['production', true],
    [undefined, true],
    ['staging', true],
    ['development', false],
    ['test', false],
  ])('NODE_ENV=%p counts as a shared deployment: %p', (nodeEnv, expected) => {
    expect(isSharedDeployment({ NODE_ENV: nodeEnv as string | undefined })).toBe(expected);
  });
});
