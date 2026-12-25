import { db } from '../db/knex';
import { businessDate } from '../lib/dates';
import { logger } from '../lib/logger';

export async function markOverdueLoans(): Promise<number> {
  const updated = await db('loans')
    .where('status', 'active')
    .where('next_due_date', '<', businessDate())
    .update({ status: 'overdue' });

  if (updated > 0) {
    logger.info({ updated }, 'loans marked overdue');
  }
  return updated;
}
