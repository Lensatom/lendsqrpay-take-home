import request from 'supertest';
import { vi } from 'vitest';
import { createApp } from '../../src/app';
import { db } from '../../src/db/knex';
import { clock } from '../../src/lib/clock';
import * as ledger from '../../src/modules/wallets/ledger.repository';
import { closeConnections, createUserWithWallet, resetDatabase, walletBalance } from '../helpers/factories';

vi.mock('../../src/modules/wallets/ledger.repository', async (importActual) => {
  const actual = await importActual<typeof ledger>();
  return { ...actual, insertLedgerEntries: vi.fn(actual.insertLedgerEntries) };
});

const app = createApp();
const KEY = 'double-tap-0001';
const HOUR = 3_600_000;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('LP-102: a retried transfer is charged once', () => {
  beforeEach(resetDatabase);
  afterEach(() => clock.unfreeze());
  afterAll(closeConnections);

  // .then() makes supertest send the request now rather than when it is awaited.
  const send = (token: string, body: object, key = KEY) =>
    request(app)
      .post('/wallet/transfers')
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', key)
      .send(body)
      .then((res) => res);

  it('debits once when the same request arrives 10 times at once', async () => {
    const sender = await createUserWithWallet(100_000);
    const receiver = await createUserWithWallet(0);
    const body = { accountNumber: receiver.accountNumber, amount: 5_000 };

    const responses = await Promise.all(Array.from({ length: 10 }, () => send(sender.token, body)));

    expect(await walletBalance(receiver.user.walletId)).toBe(5_000);
    expect(await walletBalance(sender.user.walletId)).toBe(94_975);
    const succeeded = responses.filter((res) => res.status === 201);
    expect(succeeded.length).toBeGreaterThan(0);
    expect(new Set(succeeded.map((res) => res.body.data.reference)).size).toBe(1);
    for (const res of responses.filter((item) => item.status !== 201)) {
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('IDEMPOTENCY_REQUEST_IN_PROGRESS');
    }
  });

  it('answers 409 while the first request is still being processed', async () => {
    const sender = await createUserWithWallet(100_000);
    const receiver = await createUserWithWallet(0);
    const body = { accountNumber: receiver.accountNumber, amount: 5_000 };

    const blocker = await db.transaction();
    let second: Awaited<ReturnType<typeof send>> | undefined;
    let pending: Promise<unknown>[] = [];
    try {
      await blocker('wallets').where({ id: sender.user.walletId }).forUpdate().first();
      const first = send(sender.token, body);
      await sleep(300);
      const repeat = send(sender.token, body).then((res) => (second = res));
      pending = [first, repeat];
      await Promise.race([repeat, sleep(1_500)]);
      expect(second?.status).toBe(409);
      expect(second?.body.error.code).toBe('IDEMPOTENCY_REQUEST_IN_PROGRESS');
    } finally {
      await blocker.rollback();
      await Promise.all(pending);
    }
    expect(await walletBalance(receiver.user.walletId)).toBe(5_000);
  });

  it('replays a business error even if it would now succeed', async () => {
    const sender = await createUserWithWallet(1_000);
    const receiver = await createUserWithWallet(0);
    const body = { accountNumber: receiver.accountNumber, amount: 5_000 };

    const first = await send(sender.token, body);
    await db('wallets').where({ id: sender.user.walletId }).update({ balance: 50_000 });
    const second = await send(sender.token, body);

    expect(first.body.error.code).toBe('INSUFFICIENT_FUNDS');
    expect(second.status).toBe(first.status);
    expect(second.body).toEqual(first.body);
    expect(await walletBalance(receiver.user.walletId)).toBe(0);
  });

  it('replays a validation error with the identical body', async () => {
    const sender = await createUserWithWallet(50_000);
    const receiver = await createUserWithWallet(0);
    const body = { accountNumber: receiver.accountNumber, amount: 50 };

    const first = await send(sender.token, body);
    const second = await send(sender.token, body);

    expect(first.status).toBe(422);
    expect(second.status).toBe(422);
    expect(second.body).toEqual(first.body);
  });

  it('refuses a key that was used with a different body', async () => {
    const sender = await createUserWithWallet(50_000);
    const receiver = await createUserWithWallet(0);

    await send(sender.token, { accountNumber: receiver.accountNumber, amount: 1_000 });
    const res = await send(sender.token, { accountNumber: receiver.accountNumber, amount: 2_000 });

    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(await walletBalance(receiver.user.walletId)).toBe(1_000);
  });

  it('remembers a key for 24 hours and then forgets it', async () => {
    const sender = await createUserWithWallet(50_000);
    const receiver = await createUserWithWallet(0);
    const body = { accountNumber: receiver.accountNumber, amount: 1_000 };
    const start = Date.now();

    clock.freeze(new Date(start));
    const first = await send(sender.token, body);
    clock.freeze(new Date(start + 23 * HOUR));
    const sameDay = await send(sender.token, body);
    clock.freeze(new Date(start + 25 * HOUR));
    const nextDay = await send(sender.token, body);

    expect(sameDay.body).toEqual(first.body);
    expect(nextDay.status).toBe(201);
    expect(nextDay.body.data.reference).not.toBe(first.body.data.reference);
    expect(await walletBalance(receiver.user.walletId)).toBe(2_000);
  });

  it('lets the same key succeed after a server error', async () => {
    const sender = await createUserWithWallet(50_000);
    const receiver = await createUserWithWallet(0);
    const body = { accountNumber: receiver.accountNumber, amount: 1_000 };
    vi.mocked(ledger.insertLedgerEntries).mockRejectedValueOnce(new Error('database went away'));

    expect((await send(sender.token, body)).status).toBe(500);
    expect((await send(sender.token, body)).status).toBe(201);
    expect(await walletBalance(receiver.user.walletId)).toBe(1_000);
  });
});
