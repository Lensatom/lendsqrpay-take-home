import type { Instalment } from '../../src/modules/loans/loan.types';
import { dueBy, latestSlot, nextSlot } from '../../src/modules/auto-repay/slots';

const item = (number: number, dueDate: string, changes: Partial<Instalment> = {}): Instalment => ({
  number,
  dueDate,
  principal: 20_000,
  interest: 3_000,
  amount: 23_000,
  amountPaid: 0,
  status: 'pending',
  paidAt: null,
  ...changes,
});
const schedule = [item(1, '2030-06-10'), item(2, '2030-07-10')];
const at = (time: string) => new Date(`${time}:00+01:00`);

describe('Auto-repay slots, in Lagos time', () => {
  it.each([
    ['long before the due date', '2030-05-12T12:00', '2030-06-10T08:00'],
    ['early on the due date', '2030-06-10T00:30', '2030-06-10T08:00'],
    ['after the first try', '2030-06-10T08:00', '2030-06-10T14:00'],
    ['after the second try', '2030-06-10T14:01', '2030-06-10T20:00'],
    ['after the third try', '2030-06-10T20:00', '2030-06-11T08:00'],
    ['just after midnight', '2030-06-11T00:10', '2030-06-11T08:00'],
    ['on later days, once a day', '2030-06-11T08:00', '2030-06-12T08:00'],
    ['three times again when the next instalment is due', '2030-07-10T08:00', '2030-07-10T14:00'],
  ])('%s', (_label, after, expected) => {
    expect(nextSlot(schedule, at(after))).toEqual(at(expected));
  });

  it('skips instalments that are paid, and stops when all are', () => {
    const paid = item(1, '2030-06-10', { status: 'paid', amountPaid: 23_000 });
    expect(nextSlot([paid, item(2, '2030-07-10')], at('2030-06-01T12:00'))).toEqual(at('2030-07-10T08:00'));
    expect(nextSlot([paid], at('2030-06-01T12:00'))).toBeNull();
  });

  it('runs only the latest slot that was missed', () => {
    const planned = at('2030-06-10T08:00');
    expect(latestSlot(schedule, planned, at('2030-06-10T08:05'))).toEqual(planned);
    expect(latestSlot(schedule, planned, at('2030-06-10T15:00'))).toEqual(at('2030-06-10T14:00'));
    expect(latestSlot(schedule, planned, at('2030-06-13T07:59'))).toEqual(at('2030-06-12T08:00'));
  });

  it('counts everything due by the day, less what was paid', () => {
    const partly = [item(1, '2030-06-10', { amountPaid: 3_000, status: 'partially_paid' }), item(2, '2030-07-10')];
    expect(dueBy(partly, '2030-06-09')).toBe(0);
    expect(dueBy(partly, '2030-07-09')).toBe(20_000);
    expect(dueBy(partly, '2030-07-10')).toBe(43_000);
  });
});
