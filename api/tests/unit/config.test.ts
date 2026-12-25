import { vi } from 'vitest';

describe('LP-106: JWT secret', () => {
  beforeEach(() => vi.resetModules());
  afterEach(() => vi.unstubAllEnvs());

  it('refuses to start in production without a JWT secret', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('JWT_SECRET', '');

    await expect(import('../../src/config')).rejects.toThrow(/JWT_SECRET/);
  });

  it('starts in production when a JWT secret is set', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('JWT_SECRET', 'a-long-random-production-secret-value');

    const { config } = await import('../../src/config');
    expect(config.auth.jwtSecret).toBe('a-long-random-production-secret-value');
  });
});
