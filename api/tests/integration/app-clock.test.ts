import request from 'supertest';
import { vi } from 'vitest';
import { createApp } from '../../src/app';
import { db } from '../../src/db/knex';
import { clock } from '../../src/lib/clock';
import { closeConnections, createUserWithWallet, resetDatabase } from '../helpers/factories';

vi.mock('../../src/integrations/adjutor/karma.client', () => ({
  checkKarma: vi.fn(async (identity: string) => ({ identity, blacklisted: false, reason: null, checkedAt: '' })),
}));

const app = createApp();
const NOW = new Date('2031-03-05T10:00:00.000Z');

describe('Time: records are dated by the application clock, not the database', () => {
  beforeEach(async () => {
    await resetDatabase();
    clock.freeze(NOW);
  });
  afterEach(() => clock.unfreeze());
  afterAll(closeConnections);

  const datesIn = async (table: string, column = 'created_at'): Promise<string[]> =>
    (await db(table).distinct(column)).map((row) => (row[column] as Date).toISOString());

  it('dates a transfer, its history and its receipt the same', async () => {
    const sender = await createUserWithWallet(50_000);
    const receiver = await createUserWithWallet(0);
    const res = await request(app)
      .post('/wallet/transfers')
      .set('Authorization', `Bearer ${sender.token}`)
      .set('Idempotency-Key', 'app-clock-0001')
      .send({ accountNumber: receiver.accountNumber, amount: 1_000 });

    expect(res.body.data.createdAt).toBe(NOW.toISOString());
    expect(await datesIn('transfers')).toEqual([NOW.toISOString()]);
    expect(await datesIn('ledger_entries')).toEqual([NOW.toISOString()]);
  });

  it('dates loans and repayments', async () => {
    const borrower = await createUserWithWallet(0);
    const auth = { Authorization: `Bearer ${borrower.token}` };
    const loan = await request(app).post('/loans').set(auth).send({ principal: 50_000, tenureMonths: 3 });
    await request(app).post(`/loans/${loan.body.data.id}/repayments`).set(auth).send({ amount: 1_000 });

    expect(await datesIn('loans')).toEqual([NOW.toISOString()]);
    expect(await datesIn('repayments')).toEqual([NOW.toISOString()]);
    expect(await datesIn('ledger_entries')).toEqual([NOW.toISOString()]);
  });

  it('dates salary credits', async () => {
    const owner = await createUserWithWallet(0);
    await request(app)
      .post('/webhooks/funding')
      .send({
        event: 'collection.successful',
        data: {
          reference: 'COL-300001',
          accountNumber: owner.accountNumber,
          amount: 1_000,
          currency: 'NGN',
          paidAt: NOW.toISOString(),
        },
      });

    expect(await datesIn('funding_events', 'received_at')).toEqual([NOW.toISOString()]);
    expect(await datesIn('ledger_entries')).toEqual([NOW.toISOString()]);
  });

  it('dates new accounts', async () => {
    await request(app)
      .post('/auth/signup')
      .send({ firstName: 'Ada', lastName: 'Obi', email: 'ada@example.ng', phone: '08031234567', password: 'SuperSecret1' });

    expect(await datesIn('users')).toEqual([NOW.toISOString()]);
    expect(await datesIn('wallets')).toEqual([NOW.toISOString()]);
  });
});
