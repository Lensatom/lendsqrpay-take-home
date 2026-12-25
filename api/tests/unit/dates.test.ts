import { addMonths, isPastDue, msUntilNextBusinessDay, toDateString } from '../../src/lib/dates';

describe('date helpers', () => {
  it('adds calendar months', () => {
    expect(toDateString(addMonths(new Date('2025-05-15T00:00:00Z'), 1))).toBe('2025-06-15');
    expect(toDateString(addMonths(new Date('2025-11-30T00:00:00Z'), 3))).toBe('2026-02-28');
  });

  it.each([
    ['2030-06-10T23:59:30+01:00', 30_000],
    ['2030-06-10T00:00:00+01:00', 86_400_000],
    ['2030-12-31T23:00:00+01:00', 3_600_000],
  ])('counts the time left until midnight in Lagos from %s', (at, left) => {
    expect(msUntilNextBusinessDay(new Date(at))).toBe(left);
  });

  it('detects instalments that are past due', () => {
    expect(isPastDue('2025-06-10', new Date('2025-06-12T12:00:00Z'))).toBe(true);
    expect(isPastDue('2025-06-10', new Date('2025-06-08T12:00:00Z'))).toBe(false);
  });
});
