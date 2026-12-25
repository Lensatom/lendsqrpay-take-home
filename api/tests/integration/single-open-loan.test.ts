import request from 'supertest';
import { vi } from 'vitest';
import { createApp } from '../../src/app';
import { db } from '../../src/db/knex';
import { closeConnections, createUserWithWallet, resetDatabase, walletBalance } from '../helpers/factories';

vi.mock('../../src/integrations/adjutor/karma.client', () => ({
  checkKarma: vi.fn(async (identity: string) => ({
    identity,
    blacklisted: false,
    reason: null,
    checkedAt: new Date().toISOString(),
  })),
}));

const app = createApp();
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// .then() makes supertest send the request now rather than when it is awaited.
const apply = (token: string, principal = 60_000) =>
  request(app)
    .post('/loans')
    .set('Authorization', `Bearer ${token}`)
    .send({ principal, tenureMonths: 3 })
    .then((res) => res);

const openLoans = (userId: number) => db('loans').where({ user_id: userId }).whereNot({ status: 'closed' });

describe('LP-108: one open loan per borrower', () => {
  beforeEach(resetDatabase);
  afterAll(closeConnections);

  it('approves one of two applications that both arrive before either is paid out', async () => {
    const borrower = await createUserWithWallet(0);
    const blocker = await db.transaction();
    let pending: ReturnType<typeof apply>[] = [];
    try {
      // Holds both applications at the wallet, as a slow payout would.
      await blocker('wallets').where({ id: borrower.user.walletId }).forUpdate().first();
      pending = [apply(borrower.token), apply(borrower.token)];
      await sleep(400);
    } finally {
      await blocker.rollback();
    }
    const results = await Promise.all(pending);

    expect(results.map((res) => res.status).sort()).toEqual([201, 409]);
    expect(results.find((res) => res.status === 409)?.body.error.code).toBe('ACTIVE_LOAN_EXISTS');
    expect(await openLoans(borrower.user.id)).toHaveLength(1);
    expect(await walletBalance(borrower.user.walletId)).toBe(60_000);
  });

  it('pays out once when five applications arrive together', async () => {
    const borrower = await createUserWithWallet(0);
    const results = await Promise.all(Array.from({ length: 5 }, () => apply(borrower.token)));

    expect(results.map((res) => res.status).sort()).toEqual([201, 409, 409, 409, 409]);
    expect(await walletBalance(borrower.user.walletId)).toBe(60_000);
    expect(await db('ledger_entries').where({ wallet_id: borrower.user.walletId })).toHaveLength(1);
  });

  it('still approves different borrowers at the same time', async () => {
    const borrowers = [];
    for (let i = 0; i < 6; i += 1) {
      borrowers.push(await createUserWithWallet(0));
    }
    const results = await Promise.all(borrowers.map((b) => apply(b.token)));
    expect(results.map((res) => res.status)).toEqual(borrowers.map(() => 201));
  });

  it('allows a new loan once the first is fully repaid', async () => {
    const borrower = await createUserWithWallet(20_000);
    const first = await apply(borrower.token);
    const repaid = await request(app)
      .post(`/loans/${first.body.data.id}/repayments`)
      .set('Authorization', `Bearer ${borrower.token}`)
      .send({ amount: 69_000 });

    expect(repaid.body.data.loan.status).toBe('closed');
    expect((await apply(borrower.token)).status).toBe(201);
  });

  it('refuses while the open loan is overdue', async () => {
    const borrower = await createUserWithWallet(0);
    await apply(borrower.token);
    await db('loans').where({ user_id: borrower.user.id }).update({ status: 'overdue' });

    expect((await apply(borrower.token)).status).toBe(409);
  });
});
