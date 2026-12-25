import type { Knex } from 'knex';

interface Instalment {
  interest: number;
  amountPaid: number;
  lateFee?: number;
  lateFeePaid?: number;
  interestPaid?: number;
  principalPaid?: number;
}

// Each loan is updated in its own short transaction, so repayments are never blocked for long.
export const config = { transaction: false };

const kobo = (naira = 0) => Math.round(Number(naira) * 100);

/**
 * The previous API version records only amountPaid. This saves how that money was split between late fees,
 * interest and principal. The API works out the same split when it reads a loan, so nothing visible changes.
 *
 * Contract step: the previous version writes such repayments until it is drained. Safe to run again.
 */
export async function up(knex: Knex): Promise<void> {
  const loans = await knex('loans').where('amount_paid', '>', 0).select('id', 'schedule');

  for (const { id } of loans.filter((loan) => withBreakdown(loan.schedule) !== null)) {
    await knex.transaction(async (trx) => {
      const loan = await trx('loans').where({ id }).forUpdate().first('schedule');
      const schedule = withBreakdown(loan.schedule);
      if (schedule) {
        await trx('loans').where({ id }).update({ schedule: JSON.stringify(schedule) });
      }
    });
  }
}

export async function down(): Promise<void> {
  // Every version ignores fields it does not know, so there is nothing to undo.
}

function withBreakdown(value: Instalment[] | string): Instalment[] | null {
  const schedule: Instalment[] = typeof value === 'string' ? JSON.parse(value) : value;
  let changed = false;
  const updated = schedule.map((item) => {
    const paid = [kobo(item.lateFeePaid), kobo(item.interestPaid), kobo(item.principalPaid)] as const;
    let unallocated = kobo(item.amountPaid) - paid[0] - paid[1] - paid[2];
    if (unallocated <= 0) {
      return item;
    }
    changed = true;
    const toFees = Math.min(unallocated, Math.max(0, kobo(item.lateFee) - paid[0]));
    unallocated -= toFees;
    const toInterest = Math.min(unallocated, Math.max(0, kobo(item.interest) - paid[1]));
    unallocated -= toInterest;
    return {
      ...item,
      lateFeePaid: (paid[0] + toFees) / 100,
      interestPaid: (paid[1] + toInterest) / 100,
      principalPaid: (paid[2] + unallocated) / 100,
    };
  });
  return changed ? updated : null;
}
