import request from 'supertest';
import { createApp } from '../../src/app';
import { db } from '../../src/db/knex';
import { down, up } from '../../src/db/migrations/20261225120000_add_idempotency_claims';
import { clock } from '../../src/lib/clock';
import {
  CLAIM_LEASE_MS,
  claimKey,
  completeClaim,
  hashRequest,
} from '../../src/modules/idempotency/idempotency.repository';
import { createTransfer } from '../../src/modules/transfers/transfer.service';
import { closeConnections, createUserWithWallet, resetDatabase, walletBalance } from '../helpers/factories';

const app = createApp();
const KEY = 'claim-test-0001';

describe('LP-102: idempotency claims', () => {
  beforeEach(resetDatabase);
  afterEach(() => clock.unfreeze());
  afterAll(closeConnections);

  const send = (token: string, body: object, key = KEY) =>
    request(app).post('/wallet/transfers').set('Authorization', `Bearer ${token}`).set('Idempotency-Key', key).send(body);

  async function people() {
    const sender = await createUserWithWallet(50_000);
    const receiver = await createUserWithWallet(0);
    return { sender, receiver, body: { accountNumber: receiver.accountNumber, amount: 1_000 } };
  }

  async function claim(userId: number, body: object) {
    const outcome = await claimKey(userId, KEY, hashRequest(body));
    if (!('claim' in outcome)) {
      throw new Error('expected a claim');
    }
    return outcome.claim;
  }

  it('lets a retry finish a transfer whose first attempt crashed', async () => {
    const { sender, receiver, body } = await people();
    const start = Date.now();
    clock.freeze(new Date(start));
    await claim(sender.user.id, body);

    expect((await send(sender.token, body)).status).toBe(409);
    clock.freeze(new Date(start + CLAIM_LEASE_MS + 1));
    expect((await send(sender.token, body)).status).toBe(201);
    expect(await walletBalance(receiver.user.walletId)).toBe(1_000);
  });

  it('stops a slow first attempt from paying after a retry took over', async () => {
    const { sender, receiver, body } = await people();
    const start = Date.now();
    clock.freeze(new Date(start));
    const slow = await claim(sender.user.id, body);
    clock.freeze(new Date(start + CLAIM_LEASE_MS + 1));
    expect((await send(sender.token, body)).status).toBe(201);

    await expect(
      createTransfer(sender.user, body, (receipt, trx) => completeClaim(slow, { status: 201, body: { data: receipt } }, trx)),
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_REQUEST_IN_PROGRESS' });
    expect(await walletBalance(receiver.user.walletId)).toBe(1_000);
  });

  it('replays a response stored by the previous API version', async () => {
    const { sender, receiver, body } = await people();
    const stored = { data: { reference: 'TRF-OLD' } };
    await db('idempotency_keys').insert({
      user_id: sender.user.id,
      idempotency_key: KEY,
      request_hash: hashRequest(body),
      response_status: 201,
      response_body: JSON.stringify(stored),
    });

    for (let i = 0; i < 2; i += 1) {
      const res = await send(sender.token, body);
      expect(res.status).toBe(201);
      expect(res.body).toEqual(stored);
    }
    expect((await send(sender.token, { ...body, amount: 2_000 })).body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(await walletBalance(receiver.user.walletId)).toBe(0);
  });

  it('keeps keys separate per user and per letter case', async () => {
    const { sender, receiver, body } = await people();
    const other = await createUserWithWallet(50_000);

    expect((await send(sender.token, body, 'Case-Key-0001')).status).toBe(201);
    expect((await send(sender.token, { ...body, amount: 2_000 }, 'case-key-0001')).status).toBe(201);
    expect((await send(other.token, { ...body, amount: 3_000 }, 'Case-Key-0001')).status).toBe(201);
    expect(await walletBalance(receiver.user.walletId)).toBe(6_000);
  });

  it('migrates a table that already holds repeated keys', async () => {
    const { sender } = await people();
    await down(db);
    try {
      const row = {
        user_id: sender.user.id,
        idempotency_key: KEY,
        request_hash: 'x',
        response_status: 201,
        response_body: '{}',
      };
      await db('idempotency_keys').insert([row, row]);
    } finally {
      await up(db);
    }
    expect(await db('idempotency_keys').whereNull('claim_key').count({ n: '*' }).first()).toEqual({ n: 2 });
  });
});
