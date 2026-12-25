import request from 'supertest';
import { createApp } from '../../src/app';
import { db } from '../../src/db/knex';
import { closeConnections, createUserWithWallet, resetDatabase } from '../helpers/factories';

const app = createApp();
const WALLETS = 30;
const ENTRIES = 120;

describe('LP-105: transaction history stays fast', () => {
  let people: Awaited<ReturnType<typeof createUserWithWallet>>[];

  beforeAll(async () => {
    await resetDatabase();
    people = [];
    for (let i = 0; i < WALLETS; i += 1) {
      people.push(await createUserWithWallet(0));
    }
    const rows = people.flatMap((person, owner) =>
      Array.from({ length: ENTRIES }, (_, index) => ({
        wallet_id: person.user.walletId,
        direction: index % 2 === 0 ? 'credit' : 'debit',
        amount: 100 + index,
        category: index % 2 === 0 ? 'transfer_in' : 'transfer_out',
        reference: `REF-${owner}-${index}`,
        counterparty_wallet_id: people[(owner + 1 + (index % 20)) % WALLETS]?.user.walletId,
        narration: null,
        // Entries are in groups of three with the same timestamp, as a transfer and its fee are.
        created_at: new Date(Date.UTC(2025, 0, 1, 0, Math.floor(index / 3))),
      })),
    );
    await db.batchInsert('ledger_entries', rows, 1_000);
    await db.raw('ANALYZE TABLE ledger_entries');
  });
  afterAll(closeConnections);

  const history = async (query: string) => {
    const queries: { sql: string; bindings: readonly unknown[] }[] = [];
    const record = ({ sql, bindings }: { sql: string; bindings: readonly unknown[] }) => queries.push({ sql, bindings });
    db.on('query', record);
    const res = await request(app)
      .get(`/wallet/transactions?${query}`)
      .set('Authorization', `Bearer ${people[0]?.token}`);
    db.off('query', record);
    expect(res.status).toBe(200);
    return { body: res.body, queries };
  };

  it.each(['page=1&limit=10', 'page=6&limit=20', 'page=1&limit=10&sort=asc'])(
    'reads only the entries of the signed-in wallet (%s)',
    async (query) => {
      const { queries } = await history(query);
      const onLedger = queries.filter(({ sql }) => sql.includes('ledger_entries'));
      expect(onLedger.length).toBeGreaterThan(0);

      for (const { sql, bindings } of onLedger) {
        const [plan] = (await db.raw(`EXPLAIN FORMAT=TRADITIONAL ${sql}`, bindings as string[])) as [
          { table: string; type: string; rows: number; Extra: string | null }[],
        ];
        for (const step of plan.filter((item) => !item.table?.startsWith('<'))) {
          expect(step.type, sql).not.toBe('ALL');
          expect(step.rows, sql).toBeLessThanOrEqual(ENTRIES);
          expect(step.Extra ?? '', sql).not.toContain('filesort');
        }
      }
    },
  );

  it('uses the same few queries however many transactions are on the page', async () => {
    const small = await history('page=1&limit=5');
    const large = await history('page=1&limit=100');

    expect(large.body.data).toHaveLength(100);
    expect(large.queries.length).toBe(small.queries.length);
    expect(large.queries.length).toBeLessThanOrEqual(3);
  });

  it('keeps the request and response that mobile version 3 relies on', async () => {
    const { body } = await history('page=2&limit=50');

    expect(body.meta).toEqual({ page: 2, limit: 50, total: ENTRIES, pages: 3 });
    expect(body.data).toHaveLength(50);
    // Newest first, so page 2 starts at the 51st newest entry.
    const index = ENTRIES - 51;
    const other = people[1 + (index % 20)];
    expect(body.data[0]).toEqual({
      id: expect.any(Number),
      direction: 'debit',
      amount: 100 + index,
      category: 'transfer_out',
      reference: `REF-0-${index}`,
      narration: null,
      counterparty: { name: expect.stringMatching(/^Test User\d+$/), accountNumber: other?.accountNumber },
      createdAt: new Date(Date.UTC(2025, 0, 1, 0, Math.floor(index / 3))).toISOString(),
    });
  });

  it.each(['asc', 'desc'])('shows every entry exactly once across pages (%s)', async (sort) => {
    const references: string[] = [];
    for (let page = 1; page <= 18; page += 1) {
      const { body } = await history(`page=${page}&limit=7&sort=${sort}`);
      references.push(...body.data.map((item: { reference: string }) => item.reference));
    }
    const expected = Array.from({ length: ENTRIES }, (_, index) => `REF-0-${index}`);
    expect(references).toEqual(sort === 'asc' ? expected : expected.reverse());
  });
});
