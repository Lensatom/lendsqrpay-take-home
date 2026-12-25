export const CURRENCY = 'NGN';

export function roundMoney(value: number): number {
  return fromKobo(toKobo(value));
}

// 1.005 * 100 is 100.49999999999999 in floating point. Dropping the noise past 15 significant digits
// before rounding makes half a kobo round up.
export function toKobo(amount: number): number {
  return Math.round(Number((amount * 100).toPrecision(15)));
}

export function fromKobo(kobo: number): number {
  return kobo / 100;
}

export function isValidAmount(value: number): boolean {
  return Number.isFinite(value) && value > 0 && roundMoney(value) === value;
}

export function sumMoney(values: number[]): number {
  return roundMoney(values.reduce((total, value) => total + value, 0));
}
