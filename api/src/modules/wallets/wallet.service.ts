import { NotFoundError } from '../../lib/errors';
import type { AuthenticatedUser } from '../auth/auth.types';
import { listLedgerEntries } from './ledger.repository';
import { findWalletById, findWalletOwners } from './wallet.repository';
import type { TransactionsQuery } from './wallet.schemas';

export async function getWalletSummary(user: AuthenticatedUser) {
  const wallet = await findWalletById(user.walletId);
  if (!wallet) {
    throw new NotFoundError('Wallet');
  }
  const owner = (await findWalletOwners([wallet.id])).get(wallet.id);
  return {
    id: wallet.id,
    accountNumber: wallet.account_number,
    accountName: owner ? `${owner.first_name} ${owner.last_name}` : null,
    balance: wallet.balance,
    currency: wallet.currency,
    status: wallet.status,
  };
}

export async function getWalletTransactions(user: AuthenticatedUser, query: TransactionsQuery) {
  if (query.walletId !== undefined && query.walletId !== user.walletId) {
    throw new NotFoundError('Wallet');
  }

  const { rows, total } = await listLedgerEntries({
    walletId: user.walletId,
    page: query.page,
    limit: query.limit,
    sort: query.sort,
  });

  const owners = await findWalletOwners(rows.flatMap((row) => row.counterparty_wallet_id ?? []));
  const items = rows.map((row) => {
    const counterparty = owners.get(row.counterparty_wallet_id ?? 0);
    return {
      id: row.id,
      direction: row.direction,
      amount: row.amount,
      category: row.category,
      reference: row.reference,
      narration: row.narration,
      counterparty: counterparty
        ? { name: `${counterparty.first_name} ${counterparty.last_name}`, accountNumber: counterparty.account_number }
        : null,
      createdAt: row.created_at,
    };
  });

  return {
    items,
    pagination: { page: query.page, limit: query.limit, total, pages: Math.ceil(total / query.limit) },
  };
}
