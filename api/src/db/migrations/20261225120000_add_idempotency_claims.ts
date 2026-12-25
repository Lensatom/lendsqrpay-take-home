import type { Knex } from 'knex';

// Production already holds repeated (user_id, idempotency_key) pairs, so the unique rule goes on a new
// column that starts NULL. The previous API version never writes it and keeps working unchanged.
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE idempotency_keys
      ADD COLUMN claim_key VARCHAR(100) CHARACTER SET ascii COLLATE ascii_bin NULL,
      ADD COLUMN claim_token CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NULL,
      ADD COLUMN locked_until TIMESTAMP(3) NULL
  `);
  await knex.raw(`
    ALTER TABLE idempotency_keys
      ADD UNIQUE INDEX uq_idempotency_user_claim (user_id, claim_key), ALGORITHM=INPLACE, LOCK=NONE
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE idempotency_keys
      DROP INDEX uq_idempotency_user_claim,
      DROP COLUMN claim_key,
      DROP COLUMN claim_token,
      DROP COLUMN locked_until
  `);
}
