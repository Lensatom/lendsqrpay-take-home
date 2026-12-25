import type { Knex } from 'knex';
import { config } from '../../config';
import { withTransaction } from '../../db/transaction';
import { clock } from '../../lib/clock';
import { businessDate } from '../../lib/dates';
import { logger } from '../../lib/logger';
import { roundMoney } from '../../lib/money';
import { chargeLateFees } from '../loans/late-fees';
import { bringLateFeesUpToDate } from '../loans/late-fee.service';
import { parseSchedule } from '../loans/loan.presenter';
import type { LoanRow } from '../loans/loan.types';
import { logChannel, saveNotification, type MessageChannel, type Notification } from '../notifications/notification.service';
import { settleLoan } from '../repayments/repayment.service';
import { lockWalletById, type WalletRow } from '../wallets/wallet.repository';
import type { AttemptResult, AttemptRow, SettingsRow } from './auto-repay.types';
import { dueBy, latestSlot, nextSlot } from './slots';

const BATCH_SIZE = 100;
const CONCURRENCY = 8;
const MAX_TRIES = 5;
const channel: MessageChannel = logChannel;

// The lease only stops workers from repeating work that is still running. Charging once does not depend on
// it. It uses the database's time because it must mean the same to every worker, whatever its CLOCK_START.
const LEASE = 'NOW(3) + INTERVAL 15 SECOND';

// These transactions find rows by range. READ COMMITTED locks only the rows found, not the gaps between them.
const CLAIM: Knex.TransactionConfig = { isolationLevel: 'read committed' };

/** Starts everything that is due, collects it, and finishes what a crashed worker left. Returns how many it finished. */
export async function runAutoRepay(shouldStop: () => boolean = () => false): Promise<number> {
  if (!config.autoRepay.enabled) {
    return 0;
  }
  let finished = 0;
  for (const claim of [claimUnfinished, startDueAttempts]) {
    while (!shouldStop()) {
      const ids = await claim();
      if (ids.length === 0) {
        break;
      }
      finished += await collectAll(ids);
    }
  }
  return finished;
}

/**
 * Records one attempt for each loan whose slot has come. From here on the attempt will finish, even if the
 * borrower turns Auto-repay off. Workers skip rows that another worker is starting.
 */
export async function startDueAttempts(): Promise<number[]> {
  const now = clock.now();
  for (;;) {
    const { found, started } = await withTransaction(async (trx) => {
      const settings = await trx<SettingsRow>('auto_repay_settings')
        .where({ enabled: 1 })
        .where('next_attempt_at', '<=', now)
        .orderBy('next_attempt_at')
        .limit(BATCH_SIZE)
        .forUpdate()
        .skipLocked();
      if (settings.length === 0) {
        return { found: 0, started: [] };
      }
      const loans = await trx<LoanRow>('loans').whereIn(
        'id',
        settings.map((row) => row.loan_id),
      );
      const attempts = [];
      const nothingDue: { loanId: number; next: Date | null }[] = [];
      for (const { loan_id: loanId, next_attempt_at: planned } of settings) {
        const loan = loans.find((row) => row.id === loanId);
        const schedule = loan && loan.status !== 'closed' ? parseSchedule(loan.schedule) : [];
        const slot = latestSlot(schedule, planned as Date, now);
        const day = businessDate(slot);
        const amount = dueBy(chargeLateFees(schedule, day).schedule, day);
        if (amount > 0) {
          attempts.push({
            loan_id: loanId,
            scheduled_at: slot,
            amount_attempted: amount,
            started_at: now,
            lease_until: trx.raw(LEASE),
          });
        } else {
          // Paid by hand before the slot came.
          nothingDue.push({ loanId, next: nextSlot(schedule, now) });
        }
      }
      for (const { loanId, next } of nothingDue) {
        await trx('auto_repay_settings').where({ loan_id: loanId }).update({ next_attempt_at: next });
      }
      if (attempts.length === 0) {
        return { found: settings.length, started: [] };
      }
      await trx('auto_repay_attempts').insert(attempts).onConflict(['loan_id', 'scheduled_at']).ignore();
      const loanIds = attempts.map((attempt) => attempt.loan_id);
      await trx('auto_repay_settings').whereIn('loan_id', loanIds).update({ next_attempt_at: null });
      const rows = await trx<AttemptRow>('auto_repay_attempts')
        .whereIn('loan_id', loanIds)
        .whereNull('result')
        .select('id', 'loan_id');
      // Only possible if the clock was set back: this slot has already run, so move on to the next one.
      for (const loanId of loanIds.filter((id) => !rows.some((row) => row.loan_id === id))) {
        const loan = loans.find((row) => row.id === loanId) as LoanRow;
        const next = nextSlot(parseSchedule(loan.schedule), now);
        await trx('auto_repay_settings').where({ loan_id: loanId }).update({ next_attempt_at: next });
      }
      return { found: settings.length, started: rows.map((row) => row.id) };
    }, CLAIM);

    if (started.length > 0 || found === 0) {
      return started;
    }
  }
}

/** Takes over attempts whose worker stopped before finishing them. */
async function claimUnfinished(): Promise<number[]> {
  const claimed = await withTransaction(async (trx) => {
    const rows = await trx<AttemptRow>('auto_repay_attempts')
      .whereNull('result')
      .whereRaw('lease_until < NOW(3)')
      .limit(BATCH_SIZE)
      .forUpdate()
      .skipLocked()
      .select('id', 'tries');
    if (rows.length > 0) {
      await trx('auto_repay_attempts')
        .whereIn(
          'id',
          rows.map((row) => row.id),
        )
        .update({ tries: trx.raw('tries + 1'), lease_until: trx.raw(LEASE) });
    }
    return rows;
  }, CLAIM);

  const ids = [];
  for (const { id, tries } of claimed) {
    if (tries < MAX_TRIES) {
      ids.push(id);
    } else {
      await finishAttempt(id, async () => ({ result: 'failed', reason: 'Something went wrong on our side' }));
    }
  }
  return ids;
}

async function collectAll(ids: number[]): Promise<number> {
  const queue = [...ids];
  let finished = 0;
  const lane = async () => {
    for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
      try {
        if (await collectAttempt(id)) {
          finished += 1;
        }
      } catch (error) {
        // Nothing was saved. The attempt stays unfinished and is claimed again when its lease ends.
        logger.error({ err: error, attemptId: id }, 'auto-repay attempt interrupted');
      }
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, lane));
  return finished;
}

/** Collects one attempt. Safe to call any number of times, by any worker; returns true for the call that finished it. */
export function collectAttempt(attemptId: number): Promise<boolean> {
  return finishAttempt(attemptId, async ({ trx, loan, wallet, attempt }) => {
    // The attempt keeps the day of its slot, so running late never takes an instalment that became due since.
    const due = loan.status === 'closed' ? 0 : dueBy(parseSchedule(loan.schedule), businessDate(attempt.scheduled_at));
    if (due <= 0) {
      return { result: 'nothing_collected', reason: 'Already paid before this attempt' };
    }
    if (wallet.status !== 'active') {
      return { result: 'failed', reason: 'Your wallet is not active', attempted: due };
    }
    const amount = Math.min(wallet.balance, due);
    if (amount <= 0) {
      return { result: 'nothing_collected', reason: 'Your wallet was empty', attempted: due };
    }
    const reference = await settleLoan(trx, loan, wallet, amount, 'auto_collect');
    return {
      result: amount < due ? 'partial' : 'collected',
      reason: amount < due ? 'Your wallet did not have enough money' : null,
      attempted: due,
      collected: amount,
      reference,
    };
  });
}

interface Locked {
  trx: Knex.Transaction;
  loan: LoanRow;
  wallet: WalletRow;
  attempt: AttemptRow;
}

interface Outcome {
  result: AttemptResult;
  reason: string | null;
  attempted?: number;
  collected?: number;
  reference?: string;
}

/**
 * Runs `work` and saves the money it moves, the result, the notification and the next slot in one
 * transaction. The attempt's row is the proof: once it has a result, nothing more happens.
 */
async function finishAttempt(attemptId: number, work: (locked: Locked) => Promise<Outcome>): Promise<boolean> {
  const notification = await withTransaction(async (trx) => {
    const target = await trx('auto_repay_attempts as a')
      .join('loans as l', 'l.id', 'a.loan_id')
      .where('a.id', attemptId)
      .first<{ loan_id: number; wallet_id: number }>('a.loan_id', 'l.wallet_id');
    const wallet = await lockWalletById(target.wallet_id, trx);
    const found = await trx<LoanRow>('loans').where({ id: target.loan_id }).forUpdate().first();
    const attempt = await trx<AttemptRow>('auto_repay_attempts').where({ id: attemptId }).forUpdate().first();
    if (!wallet || !found || !attempt || attempt.result !== null) {
      return null;
    }

    const now = clock.now();
    const { loan } = await bringLateFeesUpToDate(trx, found, businessDate(now));
    const outcome = await work({ trx, loan, wallet, attempt });
    const attempted = outcome.attempted ?? attempt.amount_attempted;
    const collected = outcome.collected ?? 0;
    await trx('auto_repay_attempts')
      .where({ id: attemptId })
      .update({
        result: outcome.result,
        reason: outcome.reason,
        amount_attempted: attempted,
        amount_collected: collected,
        repayment_reference: outcome.reference ?? null,
        finished_at: now,
      });

    const after = await trx<LoanRow>('loans').where({ id: loan.id }).forUpdate().first('schedule', 'status');
    const next = after && after.status !== 'closed' ? nextSlot(parseSchedule(after.schedule), now) : null;
    await trx('auto_repay_settings').where({ loan_id: loan.id, enabled: 1 }).update({ next_attempt_at: next });

    const message: Notification = {
      userId: loan.user_id,
      loanId: loan.id,
      attemptId,
      ...describeOutcome(outcome, attempted, collected, loan.reference),
    };
    await saveNotification(trx, message);
    return message;
  });

  if (!notification) {
    return false;
  }
  await channel.send(notification).catch((error) => logger.warn({ err: error, attemptId }, 'message not sent'));
  return true;
}

function describeOutcome(outcome: Outcome, attempted: number, collected: number, loanReference: string) {
  const naira = (amount: number) => `NGN ${amount.toLocaleString('en-NG', { minimumFractionDigits: 2 })}`;
  const reason = outcome.reason ? `${outcome.reason}. ` : '';
  switch (outcome.result) {
    case 'collected':
      return {
        title: 'Auto-repay collected your payment',
        message: `We took ${naira(collected)} from your wallet for loan ${loanReference}.`,
      };
    case 'partial':
      return {
        title: 'Auto-repay collected part of your payment',
        message: `${reason}We took ${naira(collected)} for loan ${loanReference}. ${naira(roundMoney(attempted - collected))} is still due.`,
      };
    default:
      return {
        title: 'Auto-repay did not collect a payment',
        message: `${reason}Nothing was taken from your wallet for loan ${loanReference}.`,
      };
  }
}
