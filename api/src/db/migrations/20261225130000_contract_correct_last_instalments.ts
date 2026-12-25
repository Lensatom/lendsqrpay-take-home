import type { Knex } from 'knex';

interface Instalment {
  principal: number;
  interest: number;
  amount: number;
  status: string;
}

interface Loan {
  id: number;
  principal: number;
  interest: number;
  total_repayable: number;
  schedule: Instalment[] | string;
}

// Each loan is corrected in its own short transaction, so repayments are never blocked for long.
export const config = { transaction: false };

const kobo = (naira: number) => Math.round(Number(naira) * 100);

/**
 * Loans created before LP-103 have instalments that are a few kobo off the total. The last unpaid
 * instalment takes the difference; no money moves and total_repayable does not change.
 *
 * Contract step: the previous API version creates such loans until it is drained. Safe to run again.
 */
export async function up(knex: Knex): Promise<void> {
  const open = () => knex<Loan>('loans').whereNot('status' as never, 'closed');
  const candidates = await open().select('id', 'principal', 'interest', 'total_repayable', 'schedule');

  for (const { id } of candidates.filter((loan) => corrected(loan) !== null)) {
    await knex.transaction(async (trx) => {
      const loan = await open().transacting(trx).where({ id }).forUpdate().first();
      const schedule = loan && corrected(loan as Loan);
      if (schedule) {
        await trx('loans').where({ id }).update({ schedule: JSON.stringify(schedule) });
      }
    });
  }
}

export async function down(): Promise<void> {
  // The corrected instalments are right for every version of the code, so there is nothing to undo.
}

function corrected(loan: Loan): Instalment[] | null {
  const schedule: Instalment[] = typeof loan.schedule === 'string' ? JSON.parse(loan.schedule) : loan.schedule;
  const last = schedule.at(-1);
  if (!last || last.status === 'paid') {
    return null;
  }
  const missing = (total: number, field: 'amount' | 'principal' | 'interest') =>
    kobo(total) - schedule.reduce((sum, instalment) => sum + kobo(instalment[field]), 0);
  const amount = missing(loan.total_repayable, 'amount');
  const principal = missing(loan.principal, 'principal');
  const interest = missing(loan.interest, 'interest');

  // Rounding explains at most half a kobo per instalment. Anything larger is another problem, so leave it alone.
  const isRounding = [amount, principal, interest].every((difference) => Math.abs(difference) <= schedule.length);
  if (!isRounding || (amount === 0 && principal === 0 && interest === 0)) {
    return null;
  }
  return [
    ...schedule.slice(0, -1),
    {
      ...last,
      amount: (kobo(last.amount) + amount) / 100,
      principal: (kobo(last.principal) + principal) / 100,
      interest: (kobo(last.interest) + interest) / 100,
    },
  ];
}
