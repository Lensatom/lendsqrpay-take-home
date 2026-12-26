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

describe('Funding webhook secret', () => {
  const loadWebhooks = () => import('../../src/modules/webhooks/webhook.routes');

  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', KEY);
    vi.stubEnv('PROVIDER_WEBHOOK_SECRET', '');
  });
  afterEach(() => vi.unstubAllEnvs());

  it.each(['production', undefined])('is required when NODE_ENV is %s', async (env) => {
    vi.stubEnv('NODE_ENV', env);
    await expect(loadWebhooks()).rejects.toThrow(/PROVIDER_WEBHOOK_SECRET/);
  });

  it('is not required in development', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    await expect(loadWebhooks()).resolves.toBeDefined();
  });
});

describe('MySQL public key over a connection without TLS', () => {
  beforeEach(() => vi.resetModules());
  afterEach(() => vi.unstubAllEnvs());

  it.each([
    ['production', '', false],
    ['production', 'false', false],
    ['production', 'true', true],
    ['development', '', true],
  ])('NODE_ENV %s with DB_PRIVATE_NETWORK "%s" gives %s', async (env, privateNetwork, expected) => {
    vi.stubEnv('NODE_ENV', env);
    vi.stubEnv('DB_PRIVATE_NETWORK', privateNetwork);

    const { createKnexConfig, db } = await import('../../src/db/knex');
    expect(createKnexConfig().connection).toMatchObject({ allowPublicKeyRetrieval: expected });
    await db.destroy();
  });
});
