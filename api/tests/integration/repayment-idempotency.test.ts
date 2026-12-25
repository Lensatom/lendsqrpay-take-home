import request from 'supertest';
import { vi } from 'vitest';
import { createApp } from '../../src/app';
import { db } from '../../src/db/knex';
import { closeConnections, createUserWithWallet, resetDatabase, walletBalance } from '../helpers/factories';

vi.mock('../../src/integrations/adjutor/karma.client', () => ({
  checkKarma: vi.fn(async (identity: string) => ({ identity, blacklisted: false, reason: null, checkedAt: '' })),
}));

const app = createApp();
const KEY = 'repay-once-0001';

describe('Repayments: a retried repayment is charged once', () => {
  let borrower: Awaited<ReturnType<typeof createUserWithWallet>>;
  let loanId: number;

  beforeEach(async () => {
    await resetDatabase();
    borrower = await createUserWithWallet(0);
    const loan = await request(app)
      .post('/loans')
      .set('Authorization', `Bearer ${borrower.token}`)
      .send({ principal: 60_000, tenureMonths: 3 });
    loanId = loan.body.data.id;
  });
  afterAll(closeConnections);

  // .then() makes supertest send the request now rather than when it is awaited.
  const repay = (amount: number, key?: string, id = loanId) => {
    const call = request(app).post(`/loans/${id}/repayments`).set('Authorization', `Bearer ${borrower.token}`);
    if (key !== undefined) {
      call.set('Idempotency-Key', key);
    }
    return call.send({ amount }).then((res) => res);
  };
  const repayments = async () => Number((await db('repayments').count({ count: '*' }).first())?.count);

  it('returns the first answer when the same repayment is sent again', async () => {
    const first = await repay(5_000, KEY);
    const second = await repay(5_000, KEY);

    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(second.body).toEqual(first.body);
    expect(second.headers['idempotent-replayed']).toBe('true');
    expect(await repayments()).toBe(1);
    expect(await walletBalance(borrower.user.walletId)).toBe(55_000);
  });

  it('charges once when the same repayment arrives 10 times at once', async () => {
    const responses = await Promise.all(Array.from({ length: 10 }, () => repay(5_000, KEY)));

    expect(await repayments()).toBe(1);
    expect(await walletBalance(borrower.user.walletId)).toBe(55_000);
    expect(responses.some((res) => res.status === 201)).toBe(true);
    expect(responses.every((res) => [201, 409].includes(res.status))).toBe(true);
  });

  it('repeats a refusal', async () => {
    const first = await repay(60_000.5, KEY);
    const second = await repay(60_000.5, KEY);

    expect(first.status).toBe(422);
    expect(first.body.error.code).toBe('INSUFFICIENT_FUNDS');
    expect(second.body).toEqual(first.body);
  });

  it('refuses the same key for a different amount or loan', async () => {
    await repay(5_000, KEY);

    expect((await repay(6_000, KEY)).body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect((await repay(5_000, KEY, loanId + 1)).body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(await repayments()).toBe(1);
  });

  it('refuses a malformed key', async () => {
    expect((await repay(5_000, 'bad key!')).status).toBe(422);
    expect(await repayments()).toBe(0);
  });

  it('still accepts repayments without a key, as mobile version 3 sends them', async () => {
    expect((await repay(5_000)).status).toBe(201);
    expect((await repay(5_000)).status).toBe(201);
    expect(await repayments()).toBe(2);
  });
});
