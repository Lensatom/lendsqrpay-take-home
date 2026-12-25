import request from 'supertest';
import { vi } from 'vitest';
import { createApp } from '../../src/app';
import { db } from '../../src/db/knex';
import { markOverdueLoans } from '../../src/jobs/mark-overdue-loans';
import * as ledger from '../../src/modules/wallets/ledger.repository';
import { closeConnections, createUserWithWallet, resetDatabase, walletBalance } from '../helpers/factories';

vi.mock('../../src/integrations/adjutor/karma.client', () => ({
  checkKarma: vi.fn(async (identity: string) => ({
    identity,
    blacklisted: false,
    reason: null,
    checkedAt: new Date().toISOString(),
  })),
}));

vi.mock('../../src/modules/wallets/ledger.repository', async (importActual) => {
  const actual = await importActual<typeof ledger>();
  return { ...actual, insertLedgerEntries: vi.fn(actual.insertLedgerEntries) };
});

const app = createApp();
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
let reference = 0;

// .then() makes supertest send the request now rather than when it is awaited.
const repay = (token: string, loanId: number, amount: number) =>
  request(app)
    .post(`/loans/${loanId}/repayments`)
    .set('Authorization', `Bearer ${token}`)
    .send({ amount })
    .then((res) => res);

const salary = (accountNumber: string, amount: number) => {
  reference += 1;
  return request(app)
    .post('/webhooks/funding')
    .send({
      event: 'collection.successful',
      data: {
        reference: `SALARY-${reference}`,
        accountNumber,
        amount,
        currency: 'NGN',
        paidAt: '2025-06-01T07:00:00.000Z',
      },
    })
    .then((res) => res);
};

const transfer = (token: string, accountNumber: string, amount: number) => {
  reference += 1;
  return request(app)
    .post('/wallet/transfers')
    .set('Authorization', `Bearer ${token}`)
    .set('Idempotency-Key', `deadlock-test-${reference}`)
    .send({ accountNumber, amount })
    .then((res) => res);
};

/** 60,000 in the wallet and a 69,000 loan whose first 23,000 instalment is three days late. */
async function overdueBorrower(status = 'overdue') {
  const borrower = await createUserWithWallet(0);
  const res = await request(app)
    .post('/loans')
    .set('Authorization', `Bearer ${borrower.token}`)
    .send({ principal: 60_000, tenureMonths: 3 });
  const { id, schedule } = res.body.data;
  const dueDate = new Date(Date.now() - 3 * 86_400_000).toISOString().slice(0, 10);
  await db('loans')
    .where({ id })
    .update({
      status,
      next_due_date: dueDate,
      schedule: JSON.stringify([{ ...schedule[0], dueDate }, ...schedule.slice(1)]),
    });
  return { ...borrower, loanId: id as number };
}

async function ledgerTotal(walletId: number): Promise<number> {
  const row = await db('ledger_entries')
    .where({ wallet_id: walletId })
    .first<{ total: number }>(db.raw("SUM(IF(direction = 'credit', amount, -amount)) AS total"));
  return row.total;
}

describe('LP-110: repayments while salary credits land', () => {
  beforeEach(resetDatabase);
  // Puts the real function back.
  afterEach(() => void vi.mocked(ledger.insertLedgerEntries).mockReset());
  afterAll(closeConnections);

  it('accepts a repayment that arrives halfway through a salary credit', async () => {
    const actual = await vi.importActual<typeof ledger>('../../src/modules/wallets/ledger.repository');
    const borrower = await overdueBorrower();
    let repayment: ReturnType<typeof repay> | undefined;
    // The salary credit holds the wallet here and has not reached the loan yet.
    vi.mocked(ledger.insertLedgerEntries).mockImplementationOnce(async (entries, conn) => {
      repayment = repay(borrower.token, borrower.loanId, 10_000);
      await sleep(400);
      return actual.insertLedgerEntries(entries, conn);
    });

    const credited = await salary(borrower.accountNumber, 50_000);
    const repaid = await repayment;

    expect(credited.body.outcome).toBe('credited_and_collected');
    expect(repaid?.status).toBe(201);
    expect(await walletBalance(borrower.user.walletId)).toBe(77_000);
    expect(await ledgerTotal(borrower.user.walletId)).toBe(77_000);
    const loan = await db('loans').where({ id: borrower.loanId }).first();
    expect(loan.amount_paid).toBe(33_000);
  });

  it('survives a burst of salaries and repayments', async () => {
    const borrowers = [];
    for (let i = 0; i < 8; i += 1) {
      borrowers.push(await overdueBorrower());
    }
    const results = await Promise.all(
      borrowers.flatMap((b) => [
        salary(b.accountNumber, 5_000),
        repay(b.token, b.loanId, 1_000),
        salary(b.accountNumber, 5_000),
        repay(b.token, b.loanId, 1_000),
      ]),
    );

    expect(results.filter((res) => res.status >= 500)).toHaveLength(0);
    for (const b of borrowers) {
      expect(await walletBalance(b.user.walletId)).toBe(await ledgerTotal(b.user.walletId));
      const loan = await db('loans').where({ id: b.loanId }).first();
      const paid = await db('repayments').where({ loan_id: b.loanId }).sum({ total: 'amount' }).first();
      expect(loan.amount_paid).toBe(Number(paid?.total));
    }
  });

  it('credits several salaries that reach one wallet together', async () => {
    const owners = [];
    for (let i = 0; i < 5; i += 1) {
      owners.push(await createUserWithWallet(0));
    }
    const results = await Promise.all(owners.flatMap((o) => [1, 2, 3, 4].map(() => salary(o.accountNumber, 1_000))));

    expect(results.filter((res) => res.status !== 200)).toHaveLength(0);
    for (const o of owners) {
      expect(await walletBalance(o.user.walletId)).toBe(4_000);
    }
  });

  it('accepts repayments while loans are being marked overdue', async () => {
    const borrowers = [];
    for (let i = 0; i < 8; i += 1) {
      borrowers.push(await overdueBorrower('active'));
    }
    for (let round = 0; round < 8; round += 1) {
      await db('loans').update({ status: 'active' });
      const [, ...results] = await Promise.all([
        markOverdueLoans(),
        ...borrowers.map((b) => repay(b.token, b.loanId, 100)),
      ]);
      expect(results.map((res) => (res as { status: number }).status)).toEqual(borrowers.map(() => 201));
    }
  });

  it('completes transfers when two people pay each other at once', async () => {
    const ada = await createUserWithWallet(50_000);
    const tunde = await createUserWithWallet(50_000);
    const results = await Promise.all(
      Array.from({ length: 6 }, () => [
        transfer(ada.token, tunde.accountNumber, 1_000),
        transfer(tunde.token, ada.accountNumber, 1_000),
      ]).flat(),
    );
    expect(results.map((res) => res.status)).toEqual(results.map(() => 201));
  });

  it('retries a repayment that the database cancels, and charges once', async () => {
    const borrower = await overdueBorrower();
    vi.mocked(ledger.insertLedgerEntries).mockRejectedValueOnce(
      Object.assign(new Error('Deadlock found when trying to get lock'), { code: 'ER_LOCK_DEADLOCK', errno: 1213 }),
    );

    const res = await repay(borrower.token, borrower.loanId, 10_000);

    expect(res.status).toBe(201);
    expect(await walletBalance(borrower.user.walletId)).toBe(50_000);
    expect(await db('repayments').where({ loan_id: borrower.loanId })).toHaveLength(1);
  });
});
