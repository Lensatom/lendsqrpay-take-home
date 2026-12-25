import request from 'supertest';
import { vi } from 'vitest';
import { createApp } from '../../src/app';
import { db } from '../../src/db/knex';
import { up as saveBreakdown } from '../../src/db/migrations/20261225170000_contract_save_payment_breakdown';
import { accrueLateFees } from '../../src/jobs/accrue-late-fees';
import { clock } from '../../src/lib/clock';
import type { Instalment } from '../../src/modules/loans/loan.types';
import { closeConnections, createUserWithWallet, resetDatabase, walletBalance } from '../helpers/factories';

vi.mock('../../src/integrations/adjutor/karma.client', () => ({
  checkKarma: vi.fn(async (identity: string) => ({ identity, blacklisted: false, reason: null, checkedAt: '' })),
}));

const app = createApp();
const lagos = (time: string) => clock.freeze(new Date(`${time}:00+01:00`));

/**
 * What the previous API version writes for a repayment. It knows nothing about late fees: it raises only
 * amountPaid, and keeps any other field it finds in the JSON.
 */
async function repayWithPreviousVersion(loanId: number, amount: number) {
  const loan = await db('loans').where({ id: loanId }).first();
  let remaining = amount;
  const schedule = (loan.schedule as Instalment[]).map((item) => {
    if (remaining <= 0 || item.status === 'paid') return item;
    const applied = Math.min(Math.round((item.amount - item.amountPaid) * 100) / 100, remaining);
    remaining = Math.round((remaining - applied) * 100) / 100;
    const amountPaid = Math.round((item.amountPaid + applied) * 100) / 100;
    return { ...item, amountPaid, status: amountPaid >= item.amount ? 'paid' : 'partially_paid' };
  });
  const amountPaid = loan.amount_paid + amount;
  const closed = amountPaid >= loan.total_repayable;
  await db('loans')
    .where({ id: loanId })
    .update({
      schedule: JSON.stringify(schedule),
      amount_paid: amountPaid,
      status: closed ? 'closed' : loan.status,
      next_due_date: closed ? null : (schedule.find((item) => item.status !== 'paid')?.dueDate ?? null),
    });
}

describe('Late fees', () => {
  let borrower: Awaited<ReturnType<typeof createUserWithWallet>>;
  let loanId: number;

  // 69,000 in three instalments of 23,000 (20,000 principal), due on 10 June, 10 July and 10 August 2030.
  // The fee is 100 a day, up to 4,600.
  beforeEach(async () => {
    await resetDatabase();
    lagos('2030-05-10T12:00');
    borrower = await createUserWithWallet(100_000);
    const res = await request(app)
      .post('/loans')
      .set('Authorization', `Bearer ${borrower.token}`)
      .send({ principal: 60_000, tenureMonths: 3 });
    loanId = res.body.data.id;
  });
  afterEach(() => clock.unfreeze());
  afterAll(closeConnections);

  const view = async () =>
    (await request(app).get(`/loans/${loanId}`).set('Authorization', `Bearer ${borrower.token}`)).body.data;
  const repay = (amount: number) =>
    request(app)
      .post(`/loans/${loanId}/repayments`)
      .set('Authorization', `Bearer ${borrower.token}`)
      .send({ amount })
      .then((res) => res);
  const charges = () => db('late_fee_charges').where({ loan_id: loanId }).orderBy(['instalment_number', 'fee_date']);

  it('starts at 00:00 Lagos time on the day after the due date', async () => {
    lagos('2030-06-10T23:59');
    expect(await accrueLateFees()).toMatchObject({ charges: 0 });
    lagos('2030-06-11T00:00');
    expect(await accrueLateFees()).toMatchObject({ loans: 1, charges: 1 });

    const loan = await view();
    expect(loan.schedule[0]).toMatchObject({
      amount: 23_000,
      lateFee: 100,
      lateFeePaid: 0,
      interestPaid: 0,
      principalPaid: 0,
    });
    expect(loan).toMatchObject({ outstanding: 69_100, totalRepayable: 69_000 });
  });

  it('does not charge twice for the same day', async () => {
    lagos('2030-06-20T00:10');
    await accrueLateFees();
    const [loan, rows] = [await view(), await charges()];
    lagos('2030-06-20T23:50');

    expect(await accrueLateFees()).toMatchObject({ loans: 0, charges: 0 });
    expect(await view()).toEqual(loan);
    expect(await charges()).toEqual(rows);
    expect(loan.schedule[0].lateFee).toBe(1_000);

    lagos('2030-06-21T00:00');
    await accrueLateFees();
    expect((await view()).schedule[0].lateFee).toBe(1_100);
  });

  it('charges once when several workers run at the same moment', async () => {
    lagos('2030-06-20T00:00');
    await Promise.all([accrueLateFees(), accrueLateFees(), accrueLateFees(), accrueLateFees()]);

    expect((await view()).schedule[0].lateFee).toBe(1_000);
    expect(await charges()).toHaveLength(10);
  });

  it('refuses a second record for the same day in the database', async () => {
    lagos('2030-06-11T00:00');
    await accrueLateFees();
    const { id: _id, ...row } = (await charges())[0];

    await expect(db('late_fee_charges').insert(row)).rejects.toMatchObject({ code: 'ER_DUP_ENTRY' });
  });

  it('keeps every value needed to check a fee', async () => {
    lagos('2030-06-12T06:00');
    await accrueLateFees();

    const loan = await db('loans').where({ id: loanId }).first();
    const [first] = await charges();
    expect(first).toMatchObject({
      loan_reference: loan.reference,
      instalment_number: 1,
      unpaid_principal: 20_000,
      daily_rate: 0.005,
      fee_limit: 4_600,
      amount: 100,
      rule_version: 1,
    });
    expect((first.fee_date as Date).toISOString().slice(0, 10)).toBe('2030-06-11');
    expect((first.created_at as Date).toISOString()).toBe('2030-06-12T05:00:00.000Z');
  });

  it('changes nothing when saving the record fails', async () => {
    lagos('2030-06-11T00:00');
    const before = await db('loans').where({ id: loanId }).first();
    await accrueLateFees();
    // Puts the loan back as if the day had never been charged, so the record collides.
    await db('loans')
      .where({ id: loanId })
      .update({ schedule: JSON.stringify(before.schedule), total_repayable: before.total_repayable });

    await expect(accrueLateFees()).rejects.toThrow(/1 loan/);
    const after = await db('loans').where({ id: loanId }).first();
    expect(after.schedule).toEqual(before.schedule);
    expect(after.total_repayable).toBe(before.total_repayable);
  });

  it('pays fees first and then charges less on the lower principal', async () => {
    lagos('2030-06-20T09:00');
    await accrueLateFees();
    expect((await repay(6_000)).body.data.loan.schedule[0]).toMatchObject({
      amountPaid: 6_000,
      lateFeePaid: 1_000,
      interestPaid: 3_000,
      principalPaid: 2_000,
    });

    lagos('2030-06-21T00:00');
    await accrueLateFees();
    const loan = await view();
    expect(loan.schedule[0]).toMatchObject({ lateFee: 1_090, lateFeePaid: 1_000, principalPaid: 2_000 });
    expect(loan.outstanding).toBe(69_000 + 1_090 - 6_000);
  });

  it('closes the loan only when the fees are paid too, and refuses more', async () => {
    lagos('2030-06-20T09:00');
    await accrueLateFees();

    expect((await repay(69_000)).body.data.loan).toMatchObject({ status: 'active', outstanding: 1_000 });
    expect((await repay(1_000.01)).body.error.code).toBe('OVERPAYMENT');
    expect((await repay(1_000)).body.data.loan).toMatchObject({ status: 'closed', outstanding: 0 });

    lagos('2030-09-20T09:00');
    expect(await accrueLateFees()).toMatchObject({ charges: 0 });
    expect(await walletBalance(borrower.user.walletId)).toBe(90_000);
  });

  it('collects fees from a salary', async () => {
    lagos('2030-06-20T09:00');
    await accrueLateFees();
    await db('loans').where({ id: loanId }).update({ status: 'overdue' });
    await request(app)
      .post('/webhooks/funding')
      .send({
        event: 'collection.successful',
        data: {
          reference: 'SALARY-FEES',
          accountNumber: borrower.accountNumber,
          amount: 1_000,
          currency: 'NGN',
          paidAt: '2030-06-20T08:00:00.000Z',
        },
      });

    expect((await view()).schedule[0]).toMatchObject({ status: 'paid', amountPaid: 24_000, lateFeePaid: 1_000 });
  });

  it('charges several late instalments separately, each up to its own limit', async () => {
    lagos('2030-08-01T00:00');
    await accrueLateFees();
    const loan = await view();

    expect(loan.schedule.map((item: { lateFee: number }) => item.lateFee)).toEqual([4_600, 2_200, 0]);
    expect(loan.outstanding).toBe(69_000 + 6_800);
    expect((await request(app).get('/loans').set('Authorization', `Bearer ${borrower.token}`)).body.data[0]).toMatchObject({
      outstanding: 75_800,
      totalRepayable: 69_000,
    });
  });

  it('stays consistent when repayments and workers overlap', async () => {
    lagos('2030-07-20T00:00');
    const results = await Promise.all([
      accrueLateFees(),
      ...Array.from({ length: 6 }, () => repay(1_000)),
      accrueLateFees(),
    ]);

    expect(results.slice(1, 7).map((res) => (res as { status: number }).status)).toEqual(Array(6).fill(201));
    const loan = await db('loans').where({ id: loanId }).first();
    const recorded = (await charges()).reduce((sum: number, row: { amount: number }) => sum + row.amount, 0);
    const inSchedule = (loan.schedule as Instalment[]).reduce((sum, item) => sum + (item.lateFee ?? 0), 0);
    expect(inSchedule).toBeCloseTo(recorded, 2);
    expect(loan.total_repayable).toBeCloseTo(69_000 + recorded, 2);
    expect(loan.amount_paid).toBe(6_000);
  });

  describe('while the previous version is still serving traffic', () => {
    it('shows its repayments as fees, then interest, then principal', async () => {
      lagos('2030-06-20T09:00');
      await accrueLateFees();
      await repayWithPreviousVersion(loanId, 6_000);

      const loan = await view();
      expect(loan.outstanding).toBe(64_000);
      expect(loan.schedule[0]).toMatchObject({ lateFeePaid: 1_000, interestPaid: 3_000, principalPaid: 2_000 });
    });

    it('charges the next day on the principal left after its repayment', async () => {
      lagos('2030-06-20T09:00');
      await accrueLateFees();
      await repayWithPreviousVersion(loanId, 6_000);
      lagos('2030-06-21T00:00');
      await accrueLateFees();

      expect((await view()).schedule[0]).toMatchObject({ lateFee: 1_090, lateFeePaid: 1_000, principalPaid: 2_000 });
    });

    it('counts repayments made through both versions together', async () => {
      lagos('2030-06-20T09:00');
      await accrueLateFees();
      await repayWithPreviousVersion(loanId, 500);
      await repay(2_500);
      await repayWithPreviousVersion(loanId, 3_000);

      expect((await view()).schedule[0]).toMatchObject({
        amountPaid: 6_000,
        lateFeePaid: 1_000,
        interestPaid: 3_000,
        principalPaid: 2_000,
      });
    });

    it('does not let it close a loan that still owes fees', async () => {
      lagos('2030-06-20T09:00');
      await accrueLateFees();
      await repayWithPreviousVersion(loanId, 69_000);
      expect(await view()).toMatchObject({ status: 'active', outstanding: 1_000 });
    });

    it('saves the breakdown of its repayments in the contract migration', async () => {
      lagos('2030-06-20T09:00');
      await accrueLateFees();
      await repayWithPreviousVersion(loanId, 6_000);
      const shown = await view();
      await saveBreakdown(db);
      await saveBreakdown(db);

      const loan = await db('loans').where({ id: loanId }).first();
      expect(loan.schedule[0]).toMatchObject({ lateFeePaid: 1_000, interestPaid: 3_000, principalPaid: 2_000 });
      expect(await view()).toEqual(shown);
    });
  });
});
