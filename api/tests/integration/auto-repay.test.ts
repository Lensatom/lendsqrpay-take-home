import request from 'supertest';
import { vi } from 'vitest';
import { createApp } from '../../src/app';
import { db } from '../../src/db/knex';
import { accrueLateFees } from '../../src/jobs/accrue-late-fees';
import { clock } from '../../src/lib/clock';
import { collectAttempt, runAutoRepay, startDueAttempts } from '../../src/modules/auto-repay/auto-repay.runner';
import * as ledger from '../../src/modules/wallets/ledger.repository';
import { closeConnections, createUserWithWallet, resetDatabase, walletBalance } from '../helpers/factories';

vi.hoisted(() => {
  process.env.AUTO_REPAY_ENABLED = 'true';
});
vi.mock('../../src/integrations/adjutor/karma.client', () => ({
  checkKarma: vi.fn(async (identity: string) => ({ identity, blacklisted: false, reason: null, checkedAt: '' })),
}));
vi.mock('../../src/modules/wallets/ledger.repository', async (importActual) => {
  const actual = await importActual<typeof ledger>();
  return { ...actual, insertLedgerEntries: vi.fn(actual.insertLedgerEntries) };
});

const app = createApp();
const lagos = (time: string) => clock.freeze(new Date(`${time}:00+01:00`));
const iso = (time: string) => new Date(`${time}:00+01:00`).toISOString();
type Borrower = Awaited<ReturnType<typeof borrow>>;

/** Borrows 60,000 on 10 May 2030: 23,000 due on 10 June, 10 July and 10 August. `balance` is what is in the wallet. */
async function borrow(balance: number) {
  lagos('2030-05-10T12:00');
  const user = await createUserWithWallet(0);
  const res = await request(app)
    .post('/loans')
    .set('Authorization', `Bearer ${user.token}`)
    .send({ principal: 60_000, tenureMonths: 3 });
  const difference = balance - 60_000;
  if (difference !== 0) {
    await db('wallets').where({ id: user.user.walletId }).update({ balance });
    await db('ledger_entries').insert({
      wallet_id: user.user.walletId,
      direction: difference > 0 ? 'credit' : 'debit',
      amount: Math.abs(difference),
      category: difference > 0 ? 'funding' : 'transfer_out',
      reference: `TOP-${user.user.walletId}`,
    });
  }
  return { ...user, loanId: res.body.data.id as number };
}

const as = (b: { token: string }) => ({ Authorization: `Bearer ${b.token}` });
const toggle = (b: Borrower, enabled: unknown, id = b.loanId) =>
  request(app).put(`/loans/${id}/auto-repay`).set(as(b)).send({ enabled });
const attempts = async (b: Borrower) =>
  (await request(app).get(`/loans/${b.loanId}/auto-repay/attempts`).set(as(b))).body.data;
const notifications = async (b: Borrower) => (await request(app).get('/notifications').set(as(b))).body.data;
const viewLoan = async (b: Borrower) => (await request(app).get(`/loans/${b.loanId}`).set(as(b))).body.data;
const repay = (b: Borrower, amount: number) =>
  request(app)
    .post(`/loans/${b.loanId}/repayments`)
    .set(as(b))
    .send({ amount })
    .then((res) => res);

/** Every naira is accounted for: wallet = ledger, loan = repayments = schedule. */
async function expectMoneyToAddUp(b: Borrower) {
  const entries = await db('ledger_entries').where({ wallet_id: b.user.walletId });
  const total = entries.reduce((sum, row) => sum + (row.direction === 'credit' ? row.amount : -row.amount), 0);
  expect(await walletBalance(b.user.walletId)).toBeCloseTo(total, 2);
  const loan = await db('loans').where({ id: b.loanId }).first();
  const repaid = await db('repayments').where({ loan_id: b.loanId }).sum({ total: 'amount' }).first();
  expect(loan.amount_paid).toBeCloseTo(Number(repaid?.total ?? 0), 2);
  const paid = loan.schedule.reduce((sum: number, row: { amountPaid: number }) => sum + row.amountPaid, 0);
  expect(paid).toBeCloseTo(loan.amount_paid, 2);
  for (const row of loan.schedule) {
    expect(row.amountPaid).toBeLessThanOrEqual(row.amount);
  }
  const collected = await db('auto_repay_attempts').where({ loan_id: b.loanId }).sum({ total: 'amount_collected' }).first();
  const auto = await db('repayments').where({ loan_id: b.loanId, source: 'auto_collect' }).sum({ total: 'amount' }).first();
  expect(Number(collected?.total ?? 0)).toBeCloseTo(Number(auto?.total ?? 0), 2);
}

describe('Auto-repay', () => {
  beforeEach(resetDatabase);
  afterEach(() => {
    clock.unfreeze();
    vi.mocked(ledger.insertLedgerEntries).mockReset();
  });
  afterAll(closeConnections);

  describe('turning it on and off', () => {
    it('returns the next attempt when turned on, and none when turned off', async () => {
      const b = await borrow(60_000);
      const on = await toggle(b, true);
      expect(on.status).toBe(200);
      expect(on.body).toEqual({ data: { enabled: true, nextAttempt: { at: iso('2030-06-10T08:00'), amount: 23_000 } } });

      const off = await toggle(b, false);
      expect(off.status).toBe(200);
      expect(off.body).toEqual({ data: { enabled: false, nextAttempt: null } });
    });

    it('includes the late fee that will have been charged by then', async () => {
      const b = await borrow(60_000);
      lagos('2030-06-12T10:00');
      await accrueLateFees();
      expect((await toggle(b, true)).body.data.nextAttempt).toEqual({ at: iso('2030-06-13T08:00'), amount: 23_300 });
    });

    it('is off until the borrower turns it on', async () => {
      const b = await borrow(60_000);
      lagos('2030-06-10T08:00');
      await runAutoRepay();
      expect(await attempts(b)).toEqual([]);
      expect((await viewLoan(b)).autoRepay).toEqual({
        enabled: false,
        nextAttempt: null,
        nextAttemptIfEnabled: { at: iso('2030-06-10T14:00'), amount: 23_000 },
        inProgress: null,
      });
    });

    it('refuses other people, bad input and repaid loans', async () => {
      const b = await borrow(100_000);
      const other = await borrow(0);
      expect((await toggle(other, true, b.loanId)).status).toBe(404);
      expect((await request(app).get(`/loans/${b.loanId}/auto-repay/attempts`).set(as(other))).status).toBe(404);
      expect((await toggle(b, 'yes')).status).toBe(422);
      expect((await request(app).put(`/loans/${b.loanId}/auto-repay`).send({ enabled: true })).status).toBe(401);

      await repay(b, 69_000);
      const res = await toggle(b, true);
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe('LOAN_CLOSED');
    });
  });

  describe('collecting', () => {
    it('takes the instalment at 08:00 on the due date, once', async () => {
      const b = await borrow(60_000);
      await toggle(b, true);
      lagos('2030-06-10T07:59');
      expect(await runAutoRepay()).toBe(0);
      lagos('2030-06-10T08:00');
      expect(await runAutoRepay()).toBe(1);
      expect(await runAutoRepay()).toBe(0);

      expect(await walletBalance(b.user.walletId)).toBe(37_000);
      expect(await attempts(b)).toEqual([
        {
          id: expect.any(Number),
          scheduledAt: iso('2030-06-10T08:00'),
          amountAttempted: 23_000,
          amountCollected: 23_000,
          result: 'collected',
          reason: null,
        },
      ]);
      const loan = await viewLoan(b);
      expect(loan.schedule[0].status).toBe('paid');
      expect(loan.autoRepay).toMatchObject({ enabled: true, nextAttempt: { at: iso('2030-07-10T08:00'), amount: 23_000 } });
      await expectMoneyToAddUp(b);
    });

    it('takes part, tries again at 14:00 and 20:00, then daily with late fees until cleared', async () => {
      const b = await borrow(10_000);
      await toggle(b, true);
      for (const time of ['2030-06-10T08:00', '2030-06-10T14:00', '2030-06-10T20:00', '2030-06-10T23:00']) {
        lagos(time);
        await runAutoRepay();
      }
      await db('wallets').where({ id: b.user.walletId }).increment('balance', 50_000);
      await db('ledger_entries').insert({ wallet_id: b.user.walletId, direction: 'credit', amount: 50_000, category: 'funding', reference: 'TOP-UP' });
      lagos('2030-06-11T08:00');
      await runAutoRepay();
      lagos('2030-06-12T08:00');
      await runAutoRepay();

      // 13,000 principal was left after the first try, so the fee for 11 June is 65.
      const seen = (await attempts(b)).map((row: Record<string, unknown>) => [
        row.scheduledAt,
        row.amountAttempted,
        row.amountCollected,
        row.result,
      ]);
      expect(seen).toEqual([
        [iso('2030-06-11T08:00'), 13_065, 13_065, 'collected'],
        [iso('2030-06-10T20:00'), 13_000, 0, 'nothing_collected'],
        [iso('2030-06-10T14:00'), 13_000, 0, 'nothing_collected'],
        [iso('2030-06-10T08:00'), 23_000, 10_000, 'partial'],
      ]);
      expect((await attempts(b))[3].reason).toEqual(expect.any(String));
      await expectMoneyToAddUp(b);
    });

    it('collects every late instalment, oldest first', async () => {
      const b = await borrow(30_000);
      lagos('2030-07-09T12:00');
      await toggle(b, true);
      lagos('2030-07-10T08:00');
      await runAutoRepay();

      const loan = await viewLoan(b);
      // 30 days late at 100 a day.
      expect((await attempts(b))[0]).toMatchObject({ amountAttempted: 49_000, amountCollected: 30_000, result: 'partial' });
      expect(loan.schedule[0]).toMatchObject({ status: 'paid', lateFeePaid: 3_000 });
      expect(loan.schedule[1].amountPaid).toBe(4_000);
    });

    it('closes the loan with the last instalment and stops', async () => {
      const b = await borrow(100_000);
      await toggle(b, true);
      for (const day of ['2030-06-10', '2030-07-10', '2030-08-10', '2030-08-11']) {
        lagos(`${day}T08:00`);
        await runAutoRepay();
      }
      const loan = await viewLoan(b);
      expect(loan.status).toBe('closed');
      expect(loan.autoRepay.nextAttempt).toBeNull();
      expect(await attempts(b)).toHaveLength(3);
      expect(await walletBalance(b.user.walletId)).toBe(31_000);
    });

    it('makes one attempt after an outage, not one per missed slot', async () => {
      const b = await borrow(0);
      await toggle(b, true);
      lagos('2030-06-10T15:30');
      await runAutoRepay();
      expect((await attempts(b)).map((row: { scheduledAt: string }) => row.scheduledAt)).toEqual([iso('2030-06-10T14:00')]);
    });

    it('makes no attempt when the instalment was already paid by hand', async () => {
      const b = await borrow(60_000);
      await toggle(b, true);
      lagos('2030-06-09T12:00');
      await repay(b, 23_000);
      lagos('2030-06-10T08:00');
      await runAutoRepay();
      expect(await attempts(b)).toEqual([]);
      lagos('2030-07-10T08:00');
      await runAutoRepay();
      expect(await attempts(b)).toHaveLength(1);
    });

    it('does not take money from a frozen wallet', async () => {
      const b = await borrow(60_000);
      await toggle(b, true);
      await db('wallets').where({ id: b.user.walletId }).update({ status: 'frozen' });
      lagos('2030-06-10T08:00');
      await runAutoRepay();
      expect((await attempts(b))[0]).toMatchObject({ result: 'failed', amountCollected: 0, reason: expect.any(String) });
      expect(await walletBalance(b.user.walletId)).toBe(60_000);
    });
  });

  describe('exactly once', () => {
    it('charges once when workers race on the same instalment', async () => {
      const borrowers = [];
      for (let i = 0; i < 6; i += 1) {
        const b = await borrow(60_000);
        await toggle(b, true);
        borrowers.push(b);
      }
      lagos('2030-06-10T08:00');
      const handled = await Promise.all([runAutoRepay(), runAutoRepay(), runAutoRepay(), runAutoRepay()]);

      expect(handled.reduce((sum, count) => sum + count, 0)).toBe(6);
      for (const b of borrowers) {
        expect(await attempts(b)).toHaveLength(1);
        expect(await walletBalance(b.user.walletId)).toBe(37_000);
        expect(await notifications(b)).toHaveLength(1);
        await expectMoneyToAddUp(b);
      }
    });

    it('charges once when workers finish the same attempt together', async () => {
      const b = await borrow(60_000);
      await toggle(b, true);
      lagos('2030-06-10T08:00');
      const [id] = (await startDueAttempts()) as [number];
      await Promise.all([collectAttempt(id), collectAttempt(id), collectAttempt(id)]);

      expect(await walletBalance(b.user.walletId)).toBe(37_000);
      expect(await db('repayments')).toHaveLength(1);
      expect(await notifications(b)).toHaveLength(1);
    });

    it('never overpays when the borrower repays during an attempt', async () => {
      const actual = await vi.importActual<typeof ledger>('../../src/modules/wallets/ledger.repository');
      const b = await borrow(60_000);
      await toggle(b, true);
      lagos('2030-06-10T08:00');
      let manual: ReturnType<typeof repay> | undefined;
      // The attempt holds the wallet here; the borrower pays the whole loan's first instalment by hand.
      vi.mocked(ledger.insertLedgerEntries).mockImplementationOnce(async (entries, conn) => {
        manual = repay(b, 23_000);
        await new Promise((resolve) => setTimeout(resolve, 300));
        return actual.insertLedgerEntries(entries, conn);
      });
      await runAutoRepay();
      const res = await manual;

      // The manual one came second, so it went to the next instalment and is what the borrower asked to pay.
      expect(res?.status).toBe(201);
      const loan = await viewLoan(b);
      expect(loan.schedule.map((row: { amountPaid: number }) => row.amountPaid)).toEqual([23_000, 23_000, 0]);
      await expectMoneyToAddUp(b);
    });

    it('takes only what is left when a manual repayment lands after the attempt has started', async () => {
      const b = await borrow(60_000);
      await toggle(b, true);
      lagos('2030-06-10T08:00');
      const [first] = (await startDueAttempts()) as [number];
      await repay(b, 20_000);
      await collectAttempt(first);
      expect((await attempts(b))[0]).toMatchObject({ amountAttempted: 3_000, amountCollected: 3_000, result: 'collected' });

      const c = await borrow(60_000);
      await toggle(c, true);
      lagos('2030-06-10T08:00');
      const [second] = (await startDueAttempts()) as [number];
      await repay(c, 23_000);
      await collectAttempt(second);
      expect((await attempts(c))[0]).toMatchObject({ amountCollected: 0, result: 'nothing_collected' });
      expect(await walletBalance(c.user.walletId)).toBe(37_000);
      await expectMoneyToAddUp(c);
    });

    it('loses and duplicates nothing when the worker dies between the debit and the allocation', async () => {
      const b = await borrow(60_000);
      await toggle(b, true);
      lagos('2030-06-10T08:00');
      vi.mocked(ledger.insertLedgerEntries).mockRejectedValueOnce(new Error('worker died after the wallet was debited'));
      await runAutoRepay();

      expect(await walletBalance(b.user.walletId)).toBe(60_000);
      expect(await attempts(b)).toEqual([]);
      expect(await notifications(b)).toEqual([]);
      expect((await viewLoan(b)).autoRepay.inProgress).toEqual({ scheduledAt: iso('2030-06-10T08:00'), amount: 23_000 });
      expect(await runAutoRepay()).toBe(0);

      await db('auto_repay_attempts').update({ lease_until: db.raw('NOW(3) - INTERVAL 1 SECOND') });
      expect(await runAutoRepay()).toBe(1);
      expect(await walletBalance(b.user.walletId)).toBe(37_000);
      expect(await attempts(b)).toHaveLength(1);
      expect(await notifications(b)).toHaveLength(1);
      await expectMoneyToAddUp(b);
    });

    it('records a failure after several crashes, tells the borrower, and tries again at the next slot', async () => {
      const b = await borrow(60_000);
      await toggle(b, true);
      lagos('2030-06-10T08:00');
      vi.mocked(ledger.insertLedgerEntries).mockRejectedValue(new Error('broken'));
      for (let i = 0; i < 6; i += 1) {
        await runAutoRepay();
        await db('auto_repay_attempts').whereNull('result').update({ lease_until: db.raw('NOW(3) - INTERVAL 1 SECOND') });
      }
      expect(await attempts(b)).toEqual([expect.objectContaining({ result: 'failed', amountCollected: 0 })]);
      expect(await notifications(b)).toHaveLength(1);

      vi.mocked(ledger.insertLedgerEntries).mockReset();
      lagos('2030-06-10T14:00');
      await runAutoRepay();
      expect((await attempts(b))[0]).toMatchObject({ result: 'collected' });
    });

    it('keeps its own day when it runs after midnight in Lagos', async () => {
      const b = await borrow(100_000);
      await toggle(b, true);
      // The second instalment becomes due at midnight, while the 20:00 attempt for the first is still unfinished.
      const loan = await db('loans').where({ id: b.loanId }).first();
      loan.schedule[1].dueDate = '2030-06-11';
      await db('loans').where({ id: b.loanId }).update({ schedule: JSON.stringify(loan.schedule) });
      await db('auto_repay_settings').update({ next_attempt_at: new Date(iso('2030-06-10T20:00')) });

      lagos('2030-06-10T23:59');
      const [id] = (await startDueAttempts()) as [number];
      lagos('2030-06-11T00:01');
      await collectAttempt(id);

      // 23,000 and one day's late fee, but not the instalment that became due today.
      expect((await attempts(b))[0]).toMatchObject({ scheduledAt: iso('2030-06-10T20:00'), amountCollected: 23_100 });
      expect((await viewLoan(b)).autoRepay.nextAttempt).toEqual({ at: iso('2030-06-11T08:00'), amount: 23_000 });
      lagos('2030-06-11T07:59');
      expect(await runAutoRepay()).toBe(0);
      lagos('2030-06-11T08:00');
      expect(await runAutoRepay()).toBe(1);
      await expectMoneyToAddUp(b);
    });
  });

  it('finishes a started attempt when turned off, but makes no more', async () => {
    const b = await borrow(10_000);
    await toggle(b, true);
    lagos('2030-06-10T08:00');
    const [id] = (await startDueAttempts()) as [number];
    expect((await toggle(b, false)).body.data).toEqual({ enabled: false, nextAttempt: null });
    await collectAttempt(id);
    expect((await attempts(b))[0]).toMatchObject({ result: 'partial', amountCollected: 10_000 });

    lagos('2030-06-10T14:00');
    expect(await runAutoRepay()).toBe(0);
    lagos('2030-06-11T08:00');
    expect(await runAutoRepay()).toBe(0);
  });

  it('makes no attempt when turned off before it starts', async () => {
    const b = await borrow(60_000);
    await toggle(b, true);
    lagos('2030-06-10T08:00');
    await toggle(b, false);
    expect(await runAutoRepay()).toBe(0);
  });

  it('does not skip a slot that is due when the borrower turns it on again', async () => {
    const b = await borrow(60_000);
    await toggle(b, true);
    lagos('2030-06-10T08:00');
    await toggle(b, true);
    expect(await runAutoRepay()).toBe(1);
  });

  it('tells the borrower about every attempt, newest first, and nobody else', async () => {
    const b = await borrow(10_000);
    const other = await borrow(0);
    await toggle(b, true);
    for (const time of ['2030-06-10T08:00', '2030-06-10T14:00']) {
      lagos(time);
      await runAutoRepay();
    }
    const list = await notifications(b);
    expect(list).toHaveLength(2);
    expect(list[0]).toMatchObject({ loanId: b.loanId, createdAt: iso('2030-06-10T14:00') });
    expect(list[1].message).toContain('10,000.00');
    expect(await notifications(other)).toEqual([]);
  });
});
