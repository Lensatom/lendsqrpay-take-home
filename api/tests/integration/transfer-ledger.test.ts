import request from 'supertest';
import { vi } from 'vitest';
import { createApp } from '../../src/app';
import { db } from '../../src/db/knex';
import * as ledger from '../../src/modules/wallets/ledger.repository';
import { closeConnections, createUserWithWallet, resetDatabase, walletBalance } from '../helpers/factories';

vi.mock('../../src/modules/wallets/ledger.repository', async (importActual) => {
  const actual = await importActual<typeof ledger>();
  return { ...actual, insertLedgerEntries: vi.fn(actual.insertLedgerEntries) };
});

const app = createApp();
let keys = 0;

async function fundedUser(balance: number) {
  const account = await createUserWithWallet(balance);
  if (balance > 0) {
    await db('ledger_entries').insert({
      wallet_id: account.user.walletId,
      direction: 'credit',
      amount: balance,
      category: 'funding',
      reference: `OPEN-${account.user.walletId}`,
    });
  }
  return account;
}

async function ledgerBalance(walletId: number): Promise<number> {
  const row = await db('ledger_entries')
    .where({ wallet_id: walletId })
    .first(db.raw("COALESCE(SUM(IF(direction = 'credit', amount, -amount)), 0) AS total"));
  return Number(row.total);
}

describe('LP-101: wallet balances always equal the ledger', () => {
  beforeEach(resetDatabase);
  afterAll(closeConnections);

  const transfer = (token: string, body: { accountNumber: string; amount: number; narration?: string }) => {
    keys += 1;
    return request(app)
      .post('/wallet/transfers')
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', `ledger-test-${keys}`)
      .send(body);
  };

  it('completes a transfer whose note is as long as the API allows', async () => {
    const sender = await fundedUser(20_000);
    const receiver = await fundedUser(0);

    const res = await transfer(sender.token, {
      accountNumber: receiver.accountNumber,
      amount: 5_000,
      narration: 'n'.repeat(200),
    });

    expect(await walletBalance(receiver.user.walletId)).toBe(await ledgerBalance(receiver.user.walletId));
    expect(res.status).toBe(201);
    expect(await walletBalance(sender.user.walletId)).toBe(await ledgerBalance(sender.user.walletId));
  });

  it('moves no money at all when a transfer fails partway', async () => {
    const sender = await fundedUser(20_000);
    const receiver = await fundedUser(0);
    vi.mocked(ledger.insertLedgerEntries).mockRejectedValueOnce(new Error('database went away'));

    const res = await transfer(sender.token, { accountNumber: receiver.accountNumber, amount: 5_000 });

    expect(res.status).toBe(500);
    expect(await walletBalance(sender.user.walletId)).toBe(20_000);
    expect(await walletBalance(receiver.user.walletId)).toBe(0);
  });

  it.each([
    [2_001, 10.01],
    [2_031, 10.16],
  ])('charges a half-kobo fee on NGN %d without drifting from the ledger', async (amount, fee) => {
    const sender = await fundedUser(100_000);
    const receiver = await fundedUser(0);

    const res = await transfer(sender.token, { accountNumber: receiver.accountNumber, amount });

    expect(await walletBalance(sender.user.walletId)).toBe(await ledgerBalance(sender.user.walletId));
    expect(res.body.data.fee).toBe(fee);
  });
});
