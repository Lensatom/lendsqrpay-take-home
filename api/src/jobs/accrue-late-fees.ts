import { db } from '../db/knex';
import { withTransaction } from '../db/transaction';
import { businessDate } from '../lib/dates';
import { logger } from '../lib/logger';
import { roundMoney } from '../lib/money';
import { bringLateFeesUpToDate } from '../modules/loans/late-fee.service';
import { chargeLateFees } from '../modules/loans/late-fees';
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
    if (!loan) {
      return [];
    }
    return (await bringLateFeesUpToDate(trx, loan, today)).charges;
  });
}
