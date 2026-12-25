import type { Knex } from 'knex';

// Salary credits copy the provider's reference, which may be 80 characters, into the ledger. Both lengths
// need a two-byte length prefix in utf8mb4, so MySQL changes only metadata; it errors instead of blocking
// writes if that is ever not possible. Safe while the previous API version is serving traffic.
export async function up(knex: Knex): Promise<void> {
  // Give up rather than make every new request wait behind a long transaction. Safe to run again.
  await knex.raw('SET SESSION lock_wait_timeout = 5');
  try {
    await knex.raw('ALTER TABLE ledger_entries MODIFY reference VARCHAR(80) NOT NULL, ALGORITHM=INPLACE, LOCK=NONE');
  } finally {
    await knex.raw('SET SESSION lock_wait_timeout = DEFAULT');
  }
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw('ALTER TABLE ledger_entries MODIFY reference VARCHAR(64) NOT NULL');
}
