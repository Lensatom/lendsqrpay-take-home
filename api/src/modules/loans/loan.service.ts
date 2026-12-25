import { config } from '../../config';
import { db, type Executor } from '../../db/knex';
import { withTransaction } from '../../db/transaction';
import { checkKarma } from '../../integrations/adjutor/karma.client';
import { BusinessRuleError, ConflictError, ForbiddenError, NotFoundError } from '../../lib/errors';
import { generateReference } from '../../lib/ids';
import { roundMoney } from '../../lib/money';
import { describeAutoRepay } from '../auto-repay/auto-repay.service';
import type { AuthenticatedUser, UserRow } from '../auth/auth.types';
import { insertLedgerEntries } from '../wallets/ledger.repository';
import { creditWallet, lockWalletById } from '../wallets/wallet.repository';
import type { ApplyForLoanInput } from './loan.schemas';
import { presentLoanDetail, presentLoanSummary } from './loan.presenter';
import type { LoanRow } from './loan.types';
import { buildLoanTerms, nextDueDate } from './schedule';
import { clock } from '../../lib/clock';

export async function listLoans(user: AuthenticatedUser) {
  const loans = await db<LoanRow>('loans').where('user_id', user.id).orderBy('created_at', 'desc');
  return loans.map(presentLoanSummary);
}

export async function getLoan(user: AuthenticatedUser, loanId: number) {
  const loan = await db<LoanRow>('loans').where({ id: loanId, user_id: user.id }).first();
  if (!loan) {
    throw new NotFoundError('Loan');
  }
  return {
    ...presentLoanDetail(loan),
    ...(config.autoRepay.enabled ? { autoRepay: await describeAutoRepay(loan) } : {}),
  };
}

async function assertNoOpenLoan(userId: number, conn: Executor): Promise<void> {
  const openLoan = await conn<LoanRow>('loans')
    .where('user_id', userId)
    .whereIn('status', ['active', 'overdue'])
    .first('id');
  if (openLoan) {
    throw new ConflictError('ACTIVE_LOAN_EXISTS', 'You already have a loan that is not fully repaid');
  }
}

export async function applyForLoan(user: AuthenticatedUser, input: ApplyForLoanInput) {
  // Repeated applications stop here without calling Karma. The check that counts is the one under the wallet lock.
  await assertNoOpenLoan(user.id, db);

  const applicant = await db<UserRow>('users').where({ id: user.id }).first('email', 'phone');
  if (!applicant) {
    throw new NotFoundError('User');
  }
  const [byEmail, byPhone] = await Promise.all([checkKarma(applicant.email), checkKarma(applicant.phone)]);
  if (byEmail.blacklisted || byPhone.blacklisted) {
    throw new ForbiddenError('We are unable to offer you a loan at this time');
  }

  const loanId = await withTransaction(async (trx) => {
    // The wallet lock makes one borrower's applications take turns, so it must come before the check.
    const wallet = await lockWalletById(user.walletId, trx);
    if (!wallet || wallet.status !== 'active') {
      throw new BusinessRuleError('WALLET_UNAVAILABLE', 'Your wallet cannot receive a disbursement right now');
    }

    await assertNoOpenLoan(user.id, trx);

    const disbursedAt = clock.now();
    const terms = buildLoanTerms({
      principal: input.principal,
      tenureMonths: input.tenureMonths,
      monthlyInterestRate: config.loans.monthlyInterestRate,
      startDate: disbursedAt,
    });
    const reference = generateReference('LN');

    const [id] = await trx('loans').insert({
      reference,
      user_id: user.id,
      wallet_id: wallet.id,
      principal: terms.principal,
      interest_rate: terms.interestRate,
      interest: terms.interest,
      total_repayable: terms.totalRepayable,
      tenure_months: input.tenureMonths,
      status: 'active',
      schedule: JSON.stringify(terms.schedule),
      next_due_date: nextDueDate(terms.schedule),
      disbursed_at: disbursedAt,
      created_at: disbursedAt,
    });

    await creditWallet(wallet.id, roundMoney(terms.principal), trx);
    await insertLedgerEntries(
      [
        {
          wallet_id: wallet.id,
          direction: 'credit',
          amount: roundMoney(terms.principal),
          category: 'loan_disbursement',
          reference,
          narration: `Loan ${reference} disbursement`,
        },
      ],
      trx,
    );

    return Number(id);
  });

  return getLoan(user, loanId);
}
