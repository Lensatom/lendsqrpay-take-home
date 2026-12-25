import type { Knex } from 'knex';

// Expand step: three new tables that the previous API version never touches.
export async function up(knex: Knex): Promise<void> {
  await knex.schema.createTable('auto_repay_settings', (table) => {
    table.bigInteger('loan_id').unsigned().primary();
    table.boolean('enabled').notNullable();
    // Null while an attempt is unfinished, when turned off, and when nothing is left to collect.
    table.timestamp('next_attempt_at', { precision: 3 }).nullable();
    table.timestamp('created_at', { precision: 3 }).notNullable();
    table.timestamp('updated_at', { precision: 3 }).notNullable();
    table.index(['enabled', 'next_attempt_at'], 'idx_auto_repay_due');
  });

  await knex.schema.createTable('auto_repay_attempts', (table) => {
    table.bigIncrements('id').unsigned().primary();
    table.bigInteger('loan_id').unsigned().notNullable();
    table.timestamp('scheduled_at', { precision: 3 }).notNullable();
    table.decimal('amount_attempted', 18, 2).notNullable();
    table.decimal('amount_collected', 18, 2).notNullable().defaultTo(0);
    // Null until the attempt is finished.
    table.enum('result', ['collected', 'partial', 'nothing_collected', 'failed']).nullable();
    table.string('reason', 200).nullable();
    table.string('repayment_reference', 50).nullable();
    table.tinyint('tries').unsigned().notNullable().defaultTo(1);
    table.timestamp('lease_until', { precision: 3 }).notNullable();
    table.timestamp('started_at', { precision: 3 }).notNullable();
    table.timestamp('finished_at', { precision: 3 }).nullable();
    // One attempt per loan and slot, whichever worker gets there first.
    table.unique(['loan_id', 'scheduled_at'], { indexName: 'uq_auto_repay_slot' });
    table.index(['result', 'lease_until'], 'idx_auto_repay_unfinished');
  });

  await knex.schema.createTable('notifications', (table) => {
    table.bigIncrements('id').unsigned().primary();
    table.bigInteger('user_id').unsigned().notNullable();
    table.bigInteger('loan_id').unsigned().nullable();
    table.bigInteger('auto_repay_attempt_id').unsigned().nullable().unique('uq_notification_attempt');
    table.string('title', 120).notNullable();
    table.string('message', 500).notNullable();
    table.timestamp('created_at', { precision: 3 }).notNullable();
    table.index(['user_id', 'created_at'], 'idx_notifications_user');
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTable('notifications');
  await knex.schema.dropTable('auto_repay_attempts');
  await knex.schema.dropTable('auto_repay_settings');
}
