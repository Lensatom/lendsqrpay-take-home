import type { Knex } from 'knex';

// Transactions keep being written while the index is built. LOCK=NONE makes MySQL refuse the change
// rather than block them. The table is locked for a moment at the start and end, so give up after
// 5 seconds if a long transaction is in the way; otherwise every new request would queue behind it.
// The previous API version works with the index and is faster for it.
export async function up(knex: Knex): Promise<void> {
  await withShortLockWait(knex, `
    ALTER TABLE ledger_entries
      ADD INDEX idx_ledger_wallet_created (wallet_id, created_at), ALGORITHM=INPLACE, LOCK=NONE
  `);
}

export async function down(knex: Knex): Promise<void> {
  await withShortLockWait(knex, `
    ALTER TABLE ledger_entries
      DROP INDEX idx_ledger_wallet_created, ALGORITHM=INPLACE, LOCK=NONE
  `);
}

async function withShortLockWait(knex: Knex, statement: string): Promise<void> {
  await knex.raw('SET SESSION lock_wait_timeout = 5');
  try {
    await knex.raw(statement);
  } finally {
    await knex.raw('SET SESSION lock_wait_timeout = DEFAULT');
  }
}
