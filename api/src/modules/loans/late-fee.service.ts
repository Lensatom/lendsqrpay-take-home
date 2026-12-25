import type { Knex } from 'knex';
import { clock } from '../../lib/clock';
import { roundMoney } from '../../lib/money';
import { chargeLateFees, LATE_FEE_RULE, type LateFeeCharge } from './late-fees';
import { parseSchedule } from './loan.presenter';
import type { LoanRow } from './loan.types';

/** Charges the days that are missing up to `today` and returns the loan as saved. `loan` must be locked by `trx`. */
export async function bringLateFeesUpToDate(
  trx: Knex.Transaction,
  loan: LoanRow,
  today: string,
): Promise<{ loan: LoanRow; charges: LateFeeCharge[] }> {
  const { schedule, charges } = chargeLateFees(parseSchedule(loan.schedule), today);
  if (loan.status === 'closed' || charges.length === 0) {
    return { loan, charges: [] };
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
  // The previous API version reads what is owed from this column, so fees are added to it.
  const totalRepayable = charges.reduce((total, charge) => roundMoney(total + charge.amount), loan.total_repayable);
  await trx('loans')
    .where({ id: loan.id })
    .update({ schedule: JSON.stringify(schedule), total_repayable: totalRepayable });
  return { loan: { ...loan, schedule, total_repayable: totalRepayable }, charges };
}
