import { fromKobo, isValidAmount, roundMoney, sumMoney, toKobo } from '../../src/lib/money';

describe('money helpers', () => {
  it('converts between naira and kobo', () => {
    expect(toKobo(1234.56)).toBe(123456);
    expect(fromKobo(123456)).toBe(1234.56);
  });

  it('rounds to two decimal places', () => {
    expect(roundMoney(10.126)).toBe(10.13);
    expect(roundMoney(10.124)).toBe(10.12);
  });

  it('sums a list of amounts', () => {
    expect(sumMoney([100, 250.5, 49.5])).toBe(400);
  });

  it('accepts only positive amounts with at most two decimals', () => {
    expect(isValidAmount(500)).toBe(true);
    expect(isValidAmount(12.5)).toBe(true);
    expect(isValidAmount(0)).toBe(false);
    expect(isValidAmount(-20)).toBe(false);
    expect(isValidAmount(1.234)).toBe(false);
  });
});

describe('LP-101: half a kobo rounds up', () => {
  it.each([
    [1.005, 1.01],
    [10.155, 10.16],
    [16.025, 16.03],
    [1.0049, 1],
  ])('rounds %d to %d', (value, expected) => {
    expect(roundMoney(value)).toBe(expected);
  });
});
