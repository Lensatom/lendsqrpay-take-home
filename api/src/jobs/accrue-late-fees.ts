import { db } from '../db/knex';
import { withTransaction } from '../db/transaction';
import { clock } from '../lib/clock';
import { businessDate } from '../lib/dates';
import { logger } from '../lib/logger';
import { roundMoney } from '../lib/money';
import { chargeLateFees, LATE_FEE_RULE } from '../modules/loans/late-fees';
import { parseSchedule } from '../modules/loans/loan.presenter';
import type { LoanRow } from '../modules/loans/loan.types';

const BATCH_SIZE = 500;

/**
 * Brings late fees up to date as of the clock; the first run is also the backfill. Each loan has its own
 * short transaction, so this can be stopped, run again, or run by several workers together.
 */
export async function accrueLateFees() {
  const today = businessDate();
  const lateLoans = () => db<LoanRow>('loans').whereNot('status', 'closed').where('next_due_date', '<', today);
  const result = { loans: 0, charges: 0, amount: 0 };
  let failed = 0;
  let lastId = 0;

  for (;;) {
    const batch = await lateLoans().where('id', '>', lastId).orderBy('id').limit(BATCH_SIZE).select('id', 'schedule');
    for (const { id, schedule } of batch) {
      // Read without a lock, to skip loans that are up to date. chargeLoan checks again under the lock.
      if (chargeLateFees(parseSchedule(schedule), today).charges.length === 0) {
        continue;
      }
      try {
        const charges = await chargeLoan(id, today);
        if (charges.length > 0) {
          result.loans += 1;
          result.charges += charges.length;
          result.amount = charges.reduce((total, charge) => roundMoney(total + charge.amount), result.amount);
        }
      } catch (error) {
        failed += 1;
        logger.error({ err: error, loanId: id }, 'late fees not charged');
      }
    }
    lastId = batch.at(-1)?.id ?? lastId;
    if (batch.length < BATCH_SIZE) {
      break;
    }
  }

  if (result.charges > 0) {
    logger.info(result, 'late fees charged');
  }
  if (failed > 0) {
    throw new Error(`Late fees could not be charged on ${failed} loan(s)`);
  }
  return result;
}

function chargeLoan(loanId: number, today: string) {
  return withTransaction(async (trx) => {
    const loan = await trx<LoanRow>('loans').where({ id: loanId }).forUpdate().first();
    if (!loan || loan.status === 'closed') {
      return [];
    }
    const { schedule, charges } = chargeLateFees(parseSchedule(loan.schedule), today);
    if (charges.length === 0) {
      return [];
    }

    const createdAt = clock.now();
    await trx('late_fee_charges').insert(
      charges.map((charge) => ({
        loan_id: loan.id,
        loan_reference: loan.reference,
        instalment_number: charge.instalmentNumber,
        fee_date: charge.day,
        unpaid_principal: charge.unpaidPrincipal,
        daily_rate: LATE_FEE_RULE.dailyRate,
        fee_limit: charge.limit,
        amount: charge.amount,
        rule_version: LATE_FEE_RULE.version,
        created_at: createdAt,
      })),
    );
    await trx('loans')
      .where({ id: loan.id })
      .update({
        schedule: JSON.stringify(schedule),
        // The previous API version reads what is owed from this column, so fees are added to it.
        total_repayable: charges.reduce((total, charge) => roundMoney(total + charge.amount), loan.total_repayable),
      });
    return charges;
  });
}
