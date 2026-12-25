import type { Knex } from 'knex';

// Expand step. A new table that the previous API version never touches, so nothing waits and nothing breaks.
export async function up(knex: Knex): Promise<void> {
  await knex.schema.createTable('late_fee_charges', (table) => {
    table.bigIncrements('id').unsigned().primary();
    table.bigInteger('loan_id').unsigned().notNullable();
    table.string('loan_reference', 50).notNullable();
    table.tinyint('instalment_number').unsigned().notNullable();
    table.date('fee_date').notNullable();
    table.decimal('unpaid_principal', 18, 2).notNullable();
    table.decimal('daily_rate', 6, 4).notNullable();
    table.decimal('fee_limit', 18, 2).notNullable();
    table.decimal('amount', 18, 2).notNullable();
    table.smallint('rule_version').unsigned().notNullable();
    table.timestamp('created_at', { precision: 3 }).notNullable();
    // One charge per instalment per Lagos day, whichever worker gets there first.
    table.unique(['loan_reference', 'instalment_number', 'fee_date'], { indexName: 'uq_late_fee_day' });
    table.index(['loan_id', 'instalment_number'], 'idx_late_fee_loan');
    table.index(['fee_date'], 'idx_late_fee_date');
  });
}

// Fees already added to loans stay there, but the record of how they were worked out is lost.
export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTable('late_fee_charges');
}
