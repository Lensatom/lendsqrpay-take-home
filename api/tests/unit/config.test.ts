import { vi } from 'vitest';

vi.mock('dotenv/config', () => ({}));

const KEY = 'a-long-random-production-secret-value';
const loadTokens = () => import('../../src/modules/auth/tokens');

describe('LP-106: JWT secret', () => {
  beforeEach(() => vi.resetModules());
  afterEach(() => vi.unstubAllEnvs());

  it.each([
    ['production', 'missing', ''],
    ['production', 'the old default', 'secret'],
    [undefined, 'missing', ''],
    [undefined, 'the old default', 'secret'],
  ])('refuses to issue tokens when NODE_ENV is %s and the secret is %s', async (env, _label, secret) => {
    vi.stubEnv('NODE_ENV', env);
    vi.stubEnv('JWT_SECRET', secret);

    await expect(loadTokens()).rejects.toThrow(/JWT_SECRET/);
  });

  it('works in production when a real secret is set', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('JWT_SECRET', KEY);

    const { signAccessToken, verifyAccessToken } = await loadTokens();
    const user = { id: 1, walletId: 2, email: 'a@example.ng' };
    expect(verifyAccessToken(signAccessToken(user))).toEqual(user);
  });

  it('still works in development without a secret', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    vi.stubEnv('JWT_SECRET', '');

    await expect(loadTokens()).resolves.toBeDefined();
  });

  it('lets migrations and the worker load config without a secret', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('JWT_SECRET', '');

    await expect(import('../../src/config')).resolves.toBeDefined();
  });
});
