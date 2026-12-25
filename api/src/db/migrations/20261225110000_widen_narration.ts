import type { Knex } from 'knex';

// Matches the 200 characters the API accepts. Both lengths need a two-byte length prefix in utf8mb4,
// so MySQL changes only metadata; it errors instead of locking the table if that is ever not possible.
export async function up(knex: Knex): Promise<void> {
  await knex.raw('ALTER TABLE ledger_entries MODIFY narration VARCHAR(200) NULL, ALGORITHM=INPLACE, LOCK=NONE');
  await knex.raw('ALTER TABLE transfers MODIFY narration VARCHAR(200) NULL, ALGORITHM=INPLACE, LOCK=NONE');
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw('ALTER TABLE transfers MODIFY narration VARCHAR(140) NULL');
  await knex.raw('ALTER TABLE ledger_entries MODIFY narration VARCHAR(140) NULL');
}
