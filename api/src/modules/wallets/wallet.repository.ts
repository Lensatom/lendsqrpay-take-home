import { db, type Executor } from '../../db/knex';

export interface WalletRow {
  id: number;
  user_id: number;
  account_number: string;
  balance: number;
  currency: string;
  status: 'active' | 'frozen';
  created_at: Date;
  updated_at: Date;
}

export function findWalletById(id: number, conn: Executor = db) {
  return conn<WalletRow>('wallets').where({ id }).first();
}

export function lockWalletById(id: number, conn: Executor) {
  return conn<WalletRow>('wallets').where({ id }).forUpdate().first();
}

/** Locks one at a time by ascending id, so two transfers between the same wallets cannot block each other. */
export async function lockWalletsInOrder(ids: number[], conn: Executor): Promise<Map<number, WalletRow>> {
  const wallets = new Map<number, WalletRow>();
  for (const id of [...new Set(ids)].sort((a, b) => a - b)) {
    const wallet = await lockWalletById(id, conn);
    if (wallet) {
      wallets.set(id, wallet);
    }
  }
  return wallets;
}

export function findWalletByAccountNumber(accountNumber: string, conn: Executor = db) {
  return conn<WalletRow>('wallets').where({ account_number: accountNumber }).first();
}

export async function creditWallet(id: number, amount: number, conn: Executor): Promise<void> {
  await conn('wallets').where({ id }).increment('balance', amount);
}

export async function setWalletBalance(id: number, balance: number, conn: Executor): Promise<void> {
  await conn('wallets').where({ id }).update({ balance });
}

export function findWalletOwner(walletId: number, conn: Executor = db) {
  return conn('wallets as w')
    .join('users as u', 'u.id', 'w.user_id')
    .where('w.id', walletId)
    .first<{ first_name: string; last_name: string; account_number: string } | undefined>(
      'u.first_name',
      'u.last_name',
      'w.account_number',
    );
}
