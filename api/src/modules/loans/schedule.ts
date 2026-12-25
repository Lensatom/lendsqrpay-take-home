import { addMonths, businessDate, parseDateString, toDateString } from '../../lib/dates';
import { fromKobo, roundMoney, toKobo } from '../../lib/money';
import { withBreakdown } from './late-fees';
import type { Instalment } from './loan.types';

export interface LoanTermsInput {
  principal: number;
  tenureMonths: number;
  monthlyInterestRate: number;
  startDate: Date;
}

export interface LoanTerms {
  principal: number;
  interestRate: number;
  interest: number;
  totalRepayable: number;
  schedule: Instalment[];
}

export function buildLoanTerms({ principal, tenureMonths, monthlyInterestRate, startDate }: LoanTermsInput): LoanTerms {
  const interest = roundMoney(principal * monthlyInterestRate * tenureMonths);
  const totalRepayable = roundMoney(principal + interest);

  return {
    principal,
    interestRate: monthlyInterestRate,
    interest,
    totalRepayable,
    schedule: buildRepaymentSchedule({ principal, interest, tenureMonths, startDate }),
  };
}

/** Equal parts rounded half up; the last part takes the remainder, so the parts always add up to the total. */
function splitKobo(total: number, parts: number): number[] {
  const each = Math.round(total / parts);
  return Array.from({ length: parts }, (_, index) => (index < parts - 1 ? each : total - each * (parts - 1)));
}

export function buildRepaymentSchedule({
  principal,
  interest,
  tenureMonths,
  startDate,
}: {
  principal: number;
  interest: number;
  tenureMonths: number;
  startDate: Date;
}): Instalment[] {
  const amounts = splitKobo(toKobo(principal) + toKobo(interest), tenureMonths);
  const principals = splitKobo(toKobo(principal), tenureMonths);
  const startDay = parseDateString(businessDate(startDate));

  return amounts.map((amountKobo, index) => {
    const principalKobo = principals[index] as number;
    return {
      number: index + 1,
      dueDate: toDateString(addMonths(startDay, index + 1)),
      principal: fromKobo(principalKobo),
      interest: fromKobo(amountKobo - principalKobo),
      amount: fromKobo(amountKobo),
      amountPaid: 0,
      status: 'pending' as const,
      paidAt: null,
    };
  });
}

export function outstandingOnSchedule(schedule: Instalment[]): number {
  return roundMoney(schedule.reduce((total, instalment) => total + (instalment.amount - instalment.amountPaid), 0));
}

/** Settles the oldest instalment completely before the next; in each, late fees, then interest, then principal. */
export function allocateRepayment(
  schedule: Instalment[],
  amount: number,
  paidAt: Date,
): { schedule: Instalment[]; allocated: number } {
  let remaining = amount;
  const updated = schedule.map((instalment) => {
    if (remaining <= 0 || instalment.status === 'paid') {
      return instalment;
    }
    const due = roundMoney(instalment.amount - instalment.amountPaid);
    const applied = Math.min(due, remaining);
    remaining = roundMoney(remaining - applied);
    const amountPaid = roundMoney(instalment.amountPaid + applied);
    const fullyPaid = amountPaid >= instalment.amount;
    return withBreakdown({
      ...withBreakdown(instalment),
      amountPaid,
      status: fullyPaid ? ('paid' as const) : ('partially_paid' as const),
      paidAt: fullyPaid ? paidAt.toISOString() : instalment.paidAt,
    });
  });

  return { schedule: updated, allocated: roundMoney(amount - remaining) };
}

export function nextDueDate(schedule: Instalment[]): string | null {
  return schedule.find((instalment) => instalment.status !== 'paid')?.dueDate ?? null;
}
