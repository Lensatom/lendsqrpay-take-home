import request from 'supertest';
import { vi } from 'vitest';
import { createApp } from '../../src/app';
import { db } from '../../src/db/knex';
import { up as correctLoans } from '../../src/db/migrations/20261225130000_contract_correct_last_instalments';
import { toKobo } from '../../src/lib/money';
import type { Instalment } from '../../src/modules/loans/loan.types';
import { buildLoanTerms } from '../../src/modules/loans/schedule';
import { closeConnections, createUserWithWallet, resetDatabase } from '../helpers/factories';

vi.mock('../../src/integrations/adjutor/karma.client', () => ({
  checkKarma: vi.fn(async (identity: string) => ({
    identity,
    blacklisted: false,
    reason: null,
    checkedAt: new Date().toISOString(),
  })),
}));

const app = createApp();
const sum = (schedule: Instalment[], field: 'amount' | 'principal' | 'interest') =>
  schedule.reduce((total, instalment) => total + toKobo(instalment[field]), 0);

describe('LP-103: instalments add up to the total repayable', () => {
  beforeEach(resetDatabase);
  afterAll(closeConnections);

  const apply = (token: string, principal: number) =>
    request(app).post('/loans').set('Authorization', `Bearer ${token}`).send({ principal, tenureMonths: 3 });

  const repay = (token: string, id: number, amount: number) =>
    request(app).post(`/loans/${id}/repayments`).set('Authorization', `Bearer ${token}`).send({ amount });

  it('adds up for every tenure and a wide range of amounts', () => {
    const wrong: string[] = [];
    for (let tenureMonths = 1; tenureMonths <= 6; tenureMonths += 1) {
      for (let kobo = 500_000; kobo <= 50_000_000; kobo += 49_999) {
        const principal = kobo / 100;
        const terms = buildLoanTerms({ principal, tenureMonths, monthlyInterestRate: 0.05, startDate: new Date() });
        const { schedule } = terms;
        const first = schedule[0] as Instalment;
        const correct =
          sum(schedule, 'amount') === toKobo(terms.totalRepayable) &&
          sum(schedule, 'principal') === kobo &&
          sum(schedule, 'interest') === toKobo(terms.interest) &&
          schedule.every((item) => toKobo(item.amount) === toKobo(item.principal) + toKobo(item.interest)) &&
          // Every instalment but the last is the same, and the last differs by a few kobo at most.
          schedule.slice(0, -1).every((item) => item.amount === first.amount && item.principal === first.principal) &&
          Math.abs(toKobo(schedule.at(-1)?.amount ?? 0) - toKobo(first.amount)) <= tenureMonths / 2;
        if (!correct) {
          wrong.push(`${principal} over ${tenureMonths}`);
        }
      }
    }
    expect(wrong.length, `for example ${wrong.slice(0, 3).join('; ')}`).toBe(0);
  });

  it('puts the difference on the last instalment', () => {
    const amounts = (principal: number) =>
      buildLoanTerms({ principal, tenureMonths: 3, monthlyInterestRate: 0.05, startDate: new Date() }).schedule.map(
        (instalment) => instalment.amount,
      );
    expect(amounts(10_000)).toEqual([3_833.33, 3_833.33, 3_833.34]);
    expect(amounts(20_000)).toEqual([7_666.67, 7_666.67, 7_666.66]);
  });

  it.each([
    ['a kobo short', 10_000],
    ['a kobo over', 20_000],
  ])('closes the loan when every instalment is paid as shown (was %s)', async (_case, principal) => {
    const borrower = await createUserWithWallet(50_000);
    const { id, schedule } = (await apply(borrower.token, principal)).body.data;

    const results = [];
    for (const instalment of schedule) {
      results.push(await repay(borrower.token, id, instalment.amount));
    }

    expect(results.map((res) => res.status)).toEqual([201, 201, 201]);
    const { loan } = results[2]?.body.data;
    expect(loan).toMatchObject({ status: 'closed', outstanding: 0 });
    expect(loan.schedule.map((item: Instalment) => item.status)).toEqual(['paid', 'paid', 'paid']);
    expect((await apply(borrower.token, principal)).status).toBe(201);
  });

  it.each([10_000, 20_000])('marks every instalment paid when a loan of %d is repaid in full', async (principal) => {
    const borrower = await createUserWithWallet(50_000);
    const { id, outstanding } = (await apply(borrower.token, principal)).body.data;
    const { loan } = (await repay(borrower.token, id, outstanding)).body.data;

    expect(loan.status).toBe('closed');
    expect(loan.schedule.map((item: Instalment) => item.status)).toEqual(['paid', 'paid', 'paid']);
  });

  describe('correcting loans that already exist', () => {
    /** Rewrites a new loan the way the old code stored it: every instalment the same. */
    async function oldLoan(principal: number) {
      const borrower = await createUserWithWallet(50_000);
      const { id, schedule } = (await apply(borrower.token, principal)).body.data;
      const [first] = schedule;
      const old = schedule.map((item: Instalment) => ({
        ...item,
        amount: first.amount,
        principal: first.principal,
        interest: first.interest,
      }));
      await db('loans').where({ id }).update({ schedule: JSON.stringify(old) });
      return { ...borrower, id: id as number, first: first as Instalment };
    }

    const load = async (id: number) => db('loans').where({ id }).first();

    it.each([10_000, 20_000])('corrects a loan of %d that is partly repaid, so it can be finished', async (principal) => {
      const { id, token, first } = await oldLoan(principal);
      await repay(token, id, first.amount + 100);
      const before = await load(id);

      await correctLoans(db);
      const after = await load(id);
      expect(sum(after.schedule, 'amount')).toBe(toKobo(after.total_repayable));
      expect(sum(after.schedule, 'principal')).toBe(toKobo(after.principal));
      expect(sum(after.schedule, 'interest')).toBe(toKobo(after.interest));
      expect(after.schedule.slice(0, 2)).toEqual(before.schedule.slice(0, 2));
      expect(after.amount_paid).toBe(before.amount_paid);

      await correctLoans(db);
      expect((await load(id)).schedule).toEqual(after.schedule);

      const { loan } = (await repay(token, id, Number((after.total_repayable - after.amount_paid).toFixed(2)))).body.data;
      expect(loan.status).toBe('closed');
      expect(loan.schedule.every((item: Instalment) => item.status === 'paid')).toBe(true);
    });

    it('leaves closed loans and larger differences alone', async () => {
      const closed = await oldLoan(10_000);
      await db('loans').where({ id: closed.id }).update({ status: 'closed' });
      const odd = await oldLoan(20_000);
      await db('loans').where({ id: odd.id }).update({ total_repayable: 23_500 });
      const before = [await load(closed.id), await load(odd.id)];

      await correctLoans(db);

      expect([await load(closed.id), await load(odd.id)]).toEqual(before);
    });
  });
});
