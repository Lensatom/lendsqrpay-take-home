import { addDays, toDateString, parseDateString } from '../../lib/dates';
import { fromKobo, toKobo } from '../../lib/money';
import type { Instalment } from './loan.types';

// Saved with every charge. Raise the version when the rule changes, so old charges can still be checked.
export const LATE_FEE_RULE = { version: 1, dailyRate: 0.005, limitRate: 0.2 } as const;

export interface LateFeeCharge {
  instalmentNumber: number;
  /** The Lagos day the charge is for. */
  day: string;
  unpaidPrincipal: number;
  limit: number;
  amount: number;
}

export type InstalmentWithBreakdown = Instalment &
  Required<Pick<Instalment, 'lateFee' | 'lateFeePaid' | 'interestPaid' | 'principalPaid'>>;

/**
 * Splits what was paid into late fees, interest and principal. The previous API version raises only
 * `amountPaid`, so anything the split does not cover yet is allocated here, in the usual order.
 */
export function withBreakdown(instalment: Instalment): InstalmentWithBreakdown {
  const lateFee = toKobo(instalment.lateFee ?? 0);
  let lateFeePaid = toKobo(instalment.lateFeePaid ?? 0);
  let interestPaid = toKobo(instalment.interestPaid ?? 0);
  let principalPaid = toKobo(instalment.principalPaid ?? 0);

  let unallocated = Math.max(0, toKobo(instalment.amountPaid) - lateFeePaid - interestPaid - principalPaid);
  const take = (due: number) => {
    const taken = Math.min(unallocated, Math.max(0, due));
    unallocated -= taken;
    return taken;
  };
  lateFeePaid += take(lateFee - lateFeePaid);
  interestPaid += take(toKobo(instalment.interest) - interestPaid);
  principalPaid += unallocated;

  return {
    ...instalment,
    lateFee: fromKobo(lateFee),
    lateFeePaid: fromKobo(lateFeePaid),
    interestPaid: fromKobo(interestPaid),
    principalPaid: fromKobo(principalPaid),
  };
}

/** What the borrower agreed to pay. The stored `amount` also contains the late fees charged so far. */
export function amountWithoutFees(instalment: Instalment): number {
  return fromKobo(toKobo(instalment.amount) - toKobo(instalment.lateFee ?? 0));
}

export function totalLateFees(schedule: Instalment[]): number {
  return fromKobo(schedule.reduce((total, instalment) => total + toKobo(instalment.lateFee ?? 0), 0));
}

/** Charges every late day up to and including `today` that has not been charged yet. */
export function chargeLateFees(
  schedule: Instalment[],
  today: string,
): { schedule: Instalment[]; charges: LateFeeCharge[] } {
  const charges: LateFeeCharge[] = [];
  const updated = schedule.map((instalment) => {
    const charged = chargeInstalment(instalment, today);
    charges.push(...charged);
    const last = charged.at(-1);
    if (!last) {
      return instalment;
    }
    const added = charged.reduce((total, charge) => total + toKobo(charge.amount), 0);
    const current = withBreakdown(instalment);
    return {
      ...current,
      amount: fromKobo(toKobo(current.amount) + added),
      lateFee: fromKobo(toKobo(current.lateFee) + added),
      lateFeeThrough: last.day,
    };
  });
  return { schedule: updated, charges };
}

function chargeInstalment(instalment: Instalment, today: string): LateFeeCharge[] {
  if (instalment.status === 'paid') {
    return [];
  }
  const { principal, principalPaid, lateFee } = withBreakdown(instalment);
  const unpaidPrincipal = fromKobo(toKobo(principal) - toKobo(principalPaid));
  const daily = toKobo(unpaidPrincipal * LATE_FEE_RULE.dailyRate);
  const limit = toKobo(amountWithoutFees(instalment) * LATE_FEE_RULE.limitRate);

  const charges: LateFeeCharge[] = [];
  let left = limit - toKobo(lateFee);
  let day = nextDay(instalment.lateFeeThrough ?? instalment.dueDate);
  while (day <= today && daily > 0 && left > 0) {
    const amount = Math.min(daily, left);
    left -= amount;
    charges.push({
      instalmentNumber: instalment.number,
      day,
      unpaidPrincipal,
      limit: fromKobo(limit),
      amount: fromKobo(amount),
    });
    day = nextDay(day);
  }
  return charges;
}

const nextDay = (day: string) => toDateString(addDays(parseDateString(day), 1));
