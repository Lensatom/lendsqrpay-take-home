import { clock } from './clock';

export const BUSINESS_TIMEZONE = 'Africa/Lagos';
const DAY_MS = 24 * 60 * 60 * 1000;

// The Swedish locale writes dates as YYYY-MM-DD.
const businessDateFormat = new Intl.DateTimeFormat('sv-SE', { timeZone: BUSINESS_TIMEZONE });

/** The Lagos calendar day, as YYYY-MM-DD, at a moment in time. */
export function businessDate(at: Date = clock.now()): string {
  return businessDateFormat.format(at);
}

export function addMonths(date: Date, months: number): Date {
  const result = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const targetMonth = result.getUTCMonth() + months;
  result.setUTCDate(1);
  result.setUTCMonth(targetMonth);
  const lastDay = new Date(Date.UTC(result.getUTCFullYear(), result.getUTCMonth() + 1, 0)).getUTCDate();
  result.setUTCDate(Math.min(date.getUTCDate(), lastDay));
  return result;
}

export function addDays(date: Date, days: number): Date {
  return new Date(date.getTime() + days * DAY_MS);
}

/** For calendar dates held as midnight UTC. Use businessDate() for a moment in time. */
export function toDateString(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export function parseDateString(value: string): Date {
  return new Date(`${value}T00:00:00.000Z`);
}

/** Lagos is one hour ahead of UTC all year. */
export function msUntilNextBusinessDay(now: Date = clock.now()): number {
  return addDays(parseDateString(businessDate(now)), 1).getTime() - 60 * 60 * 1000 - now.getTime();
}

/** The whole due date is allowed for payment: an instalment is late from the start of the next Lagos day. */
export function isPastDue(dueDate: string, now: Date = clock.now()): boolean {
  return businessDate(now) > dueDate;
}
