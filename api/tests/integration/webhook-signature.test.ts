import { createHmac } from 'node:crypto';
import request from 'supertest';
import { vi } from 'vitest';
import { createApp } from '../../src/app';
import { db } from '../../src/db/knex';
import { closeConnections, createUserWithWallet, resetDatabase, walletBalance } from '../helpers/factories';

const { SECRET } = vi.hoisted(() => {
  const value = 'provider-secret-for-this-test';
  process.env.PROVIDER_WEBHOOK_SECRET = value;
  return { SECRET: value };
});

const app = createApp();

const body = (accountNumber: string, reference = 'COL-200001', amount = 15_000) =>
  JSON.stringify({
    event: 'collection.successful',
    data: { reference, accountNumber, amount, currency: 'NGN', paidAt: '2025-06-01T10:00:00.000Z' },
  });
const sign = (payload: string, secret = SECRET, algorithm = 'sha512') =>
  `${algorithm}=${createHmac(algorithm, secret).update(payload).digest('hex')}`;

const send = (payload: string, signature?: string) => {
  const call = request(app).post('/webhooks/funding').set('Content-Type', 'application/json');
  if (signature !== undefined) {
    call.set('X-Provider-Signature', signature);
  }
  return call.send(payload);
};

describe('Funding webhook: only the provider can credit a wallet', () => {
  let owner: Awaited<ReturnType<typeof createUserWithWallet>>;

  beforeEach(async () => {
    await resetDatabase();
    owner = await createUserWithWallet(0);
  });
  afterAll(closeConnections);

  it('accepts a message signed by the provider', async () => {
    const payload = body(owner.accountNumber);
    const res = await send(payload, sign(payload));

    expect(res.status).toBe(200);
    expect(await walletBalance(owner.user.walletId)).toBe(15_000);
  });

  it('checks the exact bytes that were sent, not the JSON after parsing', async () => {
    const payload = JSON.stringify(JSON.parse(body(owner.accountNumber)), null, 2).replace('15000', '15000.00');
    const res = await send(payload, sign(payload));

    expect(res.status).toBe(200);
    expect(await walletBalance(owner.user.walletId)).toBe(15_000);
  });

  it.each([
    ['no signature', () => undefined],
    ['an empty signature', () => ''],
    ['a signature made with another secret', (payload: string) => sign(payload, 'guess')],
    ['a signature made with an empty secret', (payload: string) => sign(payload, '')],
    ['another algorithm', (payload: string) => sign(payload, SECRET, 'sha256')],
    ['a signature cut short', (payload: string) => sign(payload).slice(0, 40)],
    ['a signature that is not hex', () => `sha512=${'z'.repeat(128)}`],
    ['a signature copied from another message', () => sign(body(owner.accountNumber, 'COL-200002', 100))],
  ])('refuses a message with %s', async (_label, signature) => {
    const payload = body(owner.accountNumber);
    const res = await send(payload, signature(payload));

    expect(res.status).toBe(401);
    expect(await walletBalance(owner.user.walletId)).toBe(0);
    expect(await db('funding_events').count({ count: '*' }).first()).toEqual({ count: 0 });
  });

  it('credits a wallet when the provider reference is as long as the API allows', async () => {
    const payload = body(owner.accountNumber, `COL-${'9'.repeat(76)}`);
    const res = await send(payload, sign(payload));

    expect(res.status).toBe(200);
    expect(await walletBalance(owner.user.walletId)).toBe(15_000);
  });
});
