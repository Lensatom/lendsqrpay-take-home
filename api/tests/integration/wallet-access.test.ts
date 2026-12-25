import request from 'supertest';
import { createApp } from '../../src/app';
import { db } from '../../src/db/knex';
import { closeConnections, createUserWithWallet, resetDatabase } from '../helpers/factories';

const app = createApp();

async function addEntries(walletId: number, prefix: string, amounts: number[]) {
  await db('ledger_entries').insert(
    amounts.map((amount, index) => ({
      wallet_id: walletId,
      direction: 'credit',
      amount,
      category: 'funding',
      reference: `${prefix}-${index}`,
      created_at: new Date(Date.UTC(2025, 0, 1 + index)),
    })),
  );
}

describe('LP-106: transaction history stays private', () => {
  beforeEach(resetDatabase);
  afterAll(closeConnections);

  const history = (token: string, query: Record<string, string | number>) =>
    request(app).get('/wallet/transactions').query(query).set('Authorization', `Bearer ${token}`);

  it("does not show another user's transactions", async () => {
    const owner = await createUserWithWallet(0);
    const stranger = await createUserWithWallet(0);
    await addEntries(owner.user.walletId, 'PRIVATE', [2_500]);

    const res = await history(stranger.token, { walletId: owner.user.walletId });

    expect(JSON.stringify(res.body)).not.toContain('PRIVATE');
    expect(res.status).toBe(404);
  });

  it.each(['asc, amount desc', 'desc#', 'desc, sleep(0)'])('rejects SQL sent as the sort order: %s', async (sort) => {
    const owner = await createUserWithWallet(0);
    await addEntries(owner.user.walletId, 'OWN', [300, 100, 200]);

    const res = await history(owner.token, { sort, limit: 1 });

    expect(res.status).toBe(422);
  });

  it('still lets the dashboard send its own walletId', async () => {
    const owner = await createUserWithWallet(0);
    await addEntries(owner.user.walletId, 'OWN', [300, 100]);

    const res = await history(owner.token, { walletId: owner.user.walletId, page: 1, limit: 10, sort: 'desc' });

    expect(res.status).toBe(200);
    expect(res.body.data.map((item: { reference: string }) => item.reference)).toEqual(['OWN-1', 'OWN-0']);
  });

  it('keeps the mobile v3 request and response shape', async () => {
    const owner = await createUserWithWallet(0);
    await addEntries(owner.user.walletId, 'OWN', [300, 100, 200]);

    const res = await history(owner.token, { page: 1, limit: 2 });

    expect(res.status).toBe(200);
    expect(res.body.data.map((item: { reference: string }) => item.reference)).toEqual(['OWN-2', 'OWN-1']);
    expect(res.body.meta).toEqual({ page: 1, limit: 2, total: 3, pages: 2 });
  });
});
