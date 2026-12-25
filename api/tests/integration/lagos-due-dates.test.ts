import request from 'supertest';
import { vi } from 'vitest';
import { createApp } from '../../src/app';
import { db } from '../../src/db/knex';
import { markOverdueLoans } from '../../src/jobs/mark-overdue-loans';
import { clock } from '../../src/lib/clock';
import { isPastDue } from '../../src/lib/dates';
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

/** Freezes the clock at a Lagos wall-clock time. */
const lagos = (time: string) => clock.freeze(new Date(`${time}:00+01:00`));

/** A 69,000 loan paid out at noon on 10 May 2030: 23,000 due on 10 June, 10 July and 10 August. */
async function borrow(at = '2030-05-10T12:00') {
  lagos(at);
  const borrower = await createUserWithWallet(0);
  const res = await request(app)
    .post('/loans')
    .set('Authorization', `Bearer ${borrower.token}`)
    .send({ principal: 60_000, tenureMonths: 3 });
  expect(res.status).toBe(201);
  return { ...borrower, loanId: res.body.data.id as number, loan: res.body.data };
}

const loanStatus = async (id: number) => (await db('loans').where({ id }).first('status')).status;

const viewLoan = async (token: string, id: number) =>
  (await request(app).get(`/loans/${id}`).set('Authorization', `Bearer ${token}`)).body.data;

const repay = (token: string, id: number, amount: number) =>
  request(app).post(`/loans/${id}/repayments`).set('Authorization', `Bearer ${token}`).send({ amount });

describe('LP-104: due dates follow the Lagos calendar', () => {
  beforeEach(resetDatabase);
  afterEach(() => clock.unfreeze());
  afterAll(closeConnections);

  it.each([
    ['2030-06-10T00:00', false],
    ['2030-06-10T01:30', false],
    ['2030-06-10T23:59', false],
    ['2030-06-11T00:00', true],
    ['2030-06-11T00:30', true],
  ])('an instalment due on 10 June is late at %s Lagos time: %s', (time, late) => {
    expect(isPastDue('2030-06-10', new Date(`${time}:00+01:00`))).toBe(late);
  });

  it('marks the loan overdue only when the day after the due date begins', async () => {
    const { token, loanId } = await borrow();

    lagos('2030-06-10T23:59');
    expect(await markOverdueLoans()).toBe(0);
    expect((await viewLoan(token, loanId)).schedule[0].overdue).toBe(false);

    lagos('2030-06-11T00:00');
    expect(await markOverdueLoans()).toBe(1);
    expect(await loanStatus(loanId)).toBe('overdue');
    expect((await viewLoan(token, loanId)).schedule[0].overdue).toBe(true);
  });

  it('marks loans by the application clock, not the database clock', async () => {
    const { loanId } = await borrow('2020-05-10T12:00');
    lagos('2020-06-01T12:00');

    expect(await markOverdueLoans()).toBe(0);
    expect(await loanStatus(loanId)).toBe('active');
  });

  it('returns the loan to active when only an instalment due today is left', async () => {
    const { token, loanId } = await borrow();
    lagos('2030-07-10T09:00');
    await db('loans').where({ id: loanId }).update({ status: 'overdue' });

    expect((await repay(token, loanId, 23_000)).body.data.loan.status).toBe('active');
  });

  it('keeps the loan overdue while a late instalment is left', async () => {
    const { token, loanId } = await borrow();
    lagos('2030-07-11T00:30');
    await db('loans').where({ id: loanId }).update({ status: 'overdue' });

    expect((await repay(token, loanId, 23_000)).body.data.loan.status).toBe('overdue');
  });

  it('takes only late instalments from a salary, not one due today', async () => {
    const { accountNumber, loanId } = await borrow();
    lagos('2030-07-10T09:00');
    await db('loans').where({ id: loanId }).update({ status: 'overdue' });

    const res = await request(app)
      .post('/webhooks/funding')
      .send({
        event: 'collection.successful',
        data: { reference: 'SALARY-1', accountNumber, amount: 100_000, currency: 'NGN', paidAt: '2030-07-10T08:00:00.000Z' },
      });

    expect(res.body.outcome).toBe('credited_and_collected');
    expect((await db('loans').where({ id: loanId }).first('amount_paid')).amount_paid).toBe(23_000);
  });

  it('counts months from the Lagos day a loan is paid out', async () => {
    const { loan } = await borrow('2030-05-16T00:30');
    expect(loan.schedule.map((instalment: { dueDate: string }) => instalment.dueDate)).toEqual([
      '2030-06-16',
      '2030-07-16',
      '2030-08-16',
    ]);
    expect(loan.nextDueDate).toBe('2030-06-16');
  });

  it('keeps month-end due dates on the last day of shorter months', async () => {
    const { loan } = await borrow('2031-01-31T00:30');
    expect(loan.schedule.map((instalment: { dueDate: string }) => instalment.dueDate)).toEqual([
      '2031-02-28',
      '2031-03-31',
      '2031-04-30',
    ]);
  });
});
