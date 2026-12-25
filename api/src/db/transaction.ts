import type { Knex } from 'knex';
import { logger } from '../lib/logger';
import { db } from './knex';

const MAX_ATTEMPTS = 5;

function isDeadlock(error: unknown): boolean {
  return (error as { code?: string } | null)?.code === 'ER_LOCK_DEADLOCK';
}

/**
 * Runs `work` in a transaction and runs it again if MySQL cancels it to break a deadlock. The cancelled
 * attempt is fully rolled back, so `work` must have no effects outside `trx`.
 *
 * Lock order for every transaction: wallets by ascending id, then loans, then auto-repay attempts and settings.
 */
export async function withTransaction<T>(
  work: (trx: Knex.Transaction) => Promise<T>,
  options?: Knex.TransactionConfig,
): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await db.transaction(work, options);
    } catch (error) {
      if (!isDeadlock(error) || attempt >= MAX_ATTEMPTS) {
        throw error;
      }
      logger.warn({ attempt }, 'transaction deadlocked, retrying');
      await new Promise((resolve) => setTimeout(resolve, attempt * (10 + Math.random() * 40)));
    }
  }
}
