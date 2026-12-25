import { db } from '../../db/knex';
import { withTransaction } from '../../db/transaction';
import { clock } from '../../lib/clock';
import { businessDate } from '../../lib/dates';
import { BusinessRuleError, NotFoundError } from '../../lib/errors';
import type { AuthenticatedUser } from '../auth/auth.types';
import { chargeLateFees } from '../loans/late-fees';
import { parseSchedule } from '../loans/loan.presenter';
import type { Instalment, LoanRow } from '../loans/loan.types';
import type { AttemptRow, SettingsRow } from './auto-repay.types';
import { dueBy, nextSlot } from './slots';

export interface NextAttempt {
  at: string;
  amount: number;
}

async function findOwnLoan(user: AuthenticatedUser, loanId: number): Promise<LoanRow> {
  const loan = await db<LoanRow>('loans').where({ id: loanId, user_id: user.id }).first();
  if (!loan) {
    throw new NotFoundError('Loan');
  }
  return loan;
}

/** The amount includes the late fees that will have been charged by then. */
function describeAttempt(schedule: Instalment[], at: Date | null): NextAttempt | null {
  if (!at) {
    return null;
  }
  const day = businessDate(at);
  return { at: at.toISOString(), amount: dueBy(chargeLateFees(schedule, day).schedule, day) };
}

export async function setAutoRepay(user: AuthenticatedUser, loanId: number, enabled: boolean) {
  const loan = await findOwnLoan(user, loanId);
  if (enabled && loan.status === 'closed') {
    throw new BusinessRuleError('LOAN_CLOSED', 'This loan is already fully repaid');
  }
  const now = clock.now();

  await withTransaction(async (trx) => {
    const settings = await trx<SettingsRow>('auto_repay_settings').where({ loan_id: loanId }).forUpdate().first();
    if (settings && Boolean(settings.enabled) === enabled) {
      // Left as it is, so turning it on twice cannot skip a slot that a worker is about to start.
      return;
    }
    const values = {
      enabled,
      next_attempt_at: enabled ? nextSlot(parseSchedule(loan.schedule), now) : null,
      updated_at: now,
    };
    await trx('auto_repay_settings')
      .insert({ loan_id: loanId, created_at: now, ...values })
      .onConflict('loan_id')
      .merge(values);
  });

  const { nextAttempt } = await describeAutoRepay(loan);
  return { enabled, nextAttempt };
}

/** What the dashboard shows for a loan. */
export async function describeAutoRepay(loan: LoanRow) {
  const [settings, unfinished] = await Promise.all([
    db<SettingsRow>('auto_repay_settings').where({ loan_id: loan.id }).first(),
    db<AttemptRow>('auto_repay_attempts').where({ loan_id: loan.id }).whereNull('result').first(),
  ]);
  const schedule = loan.status === 'closed' ? [] : parseSchedule(loan.schedule);
  const now = clock.now();
  const enabled = Boolean(settings?.enabled);
  const upcoming = describeAttempt(schedule, nextSlot(schedule, now));
  // A slot that has come but that no worker has started yet.
  const waiting =
    settings?.next_attempt_at && settings.next_attempt_at <= now
      ? describeAttempt(schedule, settings.next_attempt_at)
      : null;

  return {
    enabled,
    nextAttempt: enabled ? (waiting && waiting.amount > 0 ? waiting : upcoming) : null,
    nextAttemptIfEnabled: upcoming,
    inProgress: unfinished
      ? { scheduledAt: unfinished.scheduled_at.toISOString(), amount: unfinished.amount_attempted }
      : null,
  };
}

/** Finished attempts, newest first. The one in progress, if any, is part of GET /loans/:id. */
export async function listAttempts(user: AuthenticatedUser, loanId: number) {
  await findOwnLoan(user, loanId);
  const rows = await db<AttemptRow>('auto_repay_attempts')
    .where({ loan_id: loanId })
    .whereNotNull('result')
    .orderBy([
      { column: 'scheduled_at', order: 'desc' },
      { column: 'id', order: 'desc' },
    ]);
  return rows.map((row) => ({
    id: row.id,
    scheduledAt: row.scheduled_at.toISOString(),
    amountAttempted: row.amount_attempted,
    amountCollected: row.amount_collected,
    result: row.result,
    reason: row.reason,
  }));
}
