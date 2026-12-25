import { chargeLateFees, withBreakdown } from '../../src/modules/loans/late-fees';
import type { Instalment } from '../../src/modules/loans/loan.types';
import { allocateRepayment } from '../../src/modules/loans/schedule';

const instalment = (changes: Partial<Instalment> = {}): Instalment => ({
  number: 1,
  dueDate: '2030-06-10',
  principal: 10_000,
  interest: 1_500,
  amount: 11_500,
  amountPaid: 0,
  status: 'pending',
  paidAt: null,
  ...changes,
});
const charge = (item: Instalment, today: string) => {
  const { schedule, charges } = chargeLateFees([item], today);
  return { item: withBreakdown(schedule[0] as Instalment), charges };
};
const PAID_AT = new Date('2030-06-20T10:00:00.000Z');

describe('chargeLateFees', () => {
  it.each([
    ['2030-06-09', 0],
    ['2030-06-10', 0],
    ['2030-06-11', 50],
    ['2030-06-20', 500],
    ['2030-07-26', 2_300],
    ['2030-12-31', 2_300],
  ])('charges 0.5%% of unpaid principal a day up to 20%% of the instalment: %s is %d', (today, fee) => {
    const { item, charges } = charge(instalment(), today);
    expect(item.lateFee).toBe(fee);
    expect(charges.reduce((sum, row) => sum + row.amount, 0)).toBe(fee);
  });

  it('records one charge per day, from the day after the due date', () => {
    expect(charge(instalment(), '2030-06-12').charges).toEqual([
      { instalmentNumber: 1, day: '2030-06-11', unpaidPrincipal: 10_000, limit: 2_300, amount: 50 },
      { instalmentNumber: 1, day: '2030-06-12', unpaidPrincipal: 10_000, limit: 2_300, amount: 50 },
    ]);
  });

  it('charges only the days that are missing', () => {
    const first = charge(instalment(), '2030-06-12').item;
    expect(charge(first, '2030-06-12').charges).toEqual([]);
    expect(charge(first, '2030-06-14').charges.map((row) => row.day)).toEqual(['2030-06-13', '2030-06-14']);
  });

  it.each([
    [101, 0.51],
    [100.99, 0.5],
    [1, 0.01],
    [0.99, 0],
  ])('rounds each day half up to the kobo: %d gives %d', (principal, fee) => {
    expect(charge(instalment({ principal, interest: 0, amount: principal }), '2030-06-11').item.lateFee).toBe(fee);
  });

  it('charges only what is left under the limit on the last day', () => {
    // 20% of 110 is 22.00; the daily fee is 0.50, except that 21.70 has been charged already.
    const near = instalment({ principal: 100, interest: 10, amount: 131.7, lateFee: 21.7, lateFeeThrough: '2030-07-24' });
    const { item, charges } = charge(near, '2030-07-30');
    expect(charges.map((row) => row.amount)).toEqual([0.3]);
    expect(item.lateFee).toBe(22);
  });

  it('charges nothing on a paid instalment', () => {
    expect(charge(instalment({ status: 'paid', amountPaid: 11_500 }), '2030-08-01').charges).toEqual([]);
  });

  it('uses the principal that is unpaid, counting old repayments as interest first', () => {
    const partly = instalment({ status: 'partially_paid', amountPaid: 3_500 });
    expect(charge(partly, '2030-06-11').charges[0]).toMatchObject({ unpaidPrincipal: 8_000, amount: 40 });
  });
});

describe('allocateRepayment with late fees', () => {
  it('pays fees, then interest, then principal, and later fees do not move money already allocated', () => {
    const late = charge(instalment(), '2030-06-20').item;
    const paid = allocateRepayment([late], 3_000, PAID_AT).schedule[0] as Instalment;
    expect(paid).toMatchObject({ lateFeePaid: 500, interestPaid: 1_500, principalPaid: 1_000, amountPaid: 3_000 });

    const next = charge(paid, '2030-06-21').item;
    expect(next).toMatchObject({ lateFee: 545, lateFeePaid: 500, interestPaid: 1_500, principalPaid: 1_000 });
  });

  it('settles the oldest instalment completely, with its fees, before the next', () => {
    const { schedule } = chargeLateFees([instalment(), instalment({ number: 2, dueDate: '2030-07-10' })], '2030-06-20');
    const [first, second] = allocateRepayment(schedule, 12_100, PAID_AT).schedule as [Instalment, Instalment];
    expect(first).toMatchObject({ status: 'paid', lateFeePaid: 500, interestPaid: 1_500, principalPaid: 10_000 });
    expect(second).toMatchObject({ status: 'partially_paid', amountPaid: 100, interestPaid: 100, principalPaid: 0 });
  });
});
