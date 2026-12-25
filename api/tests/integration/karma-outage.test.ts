import type { ServerResponse } from 'node:http';
import request from 'supertest';
import { vi } from 'vitest';
import { createApp } from '../../src/app';
import { db } from '../../src/db/knex';
import { clock } from '../../src/lib/clock';
import { logger } from '../../src/lib/logger';
import { closeConnections, createUserWithWallet, resetDatabase, walletBalance } from '../helpers/factories';

type Mode = 'ok' | 'slow' | 'hang' | 'drip' | 'error' | 'nonsense';

// A real HTTP server, so these tests run the real Karma client.
const karma = vi.hoisted(() => {
  const http = process.getBuiltinModule('node:http');
  const state = { mode: 'ok' as Mode, blacklist: new Set<string>(), open: new Set<ServerResponse>(), calls: 0 };
  const server = http.createServer((req, res) => {
    const identity = decodeURIComponent(req.url?.split('/').pop() ?? '');
    const answer = () => {
      const listed = state.blacklist.has(identity);
      res.writeHead(listed ? 200 : 404, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          status: listed ? 'success' : 'error',
          message: '',
          data: listed ? { karma_identity: identity, reason: 'Loan default' } : null,
        }),
      );
    };
    state.calls += 1;
    state.open.add(res);
    res.on('close', () => state.open.delete(res));

    if (state.mode === 'ok') answer();
    if (state.mode === 'slow') setTimeout(answer, 1_500);
    if (state.mode === 'error') res.writeHead(503).end('{}');
    if (state.mode === 'nonsense') res.writeHead(200, { 'content-type': 'text/html' }).end('<html>Maintenance</html>');
    if (state.mode === 'drip') {
      res.writeHead(200, { 'content-type': 'application/json' });
      const timer = setInterval(() => res.write(' '), 200);
      res.on('close', () => clearInterval(timer));
    }
  });
  server.listen(0);
  const { port } = server.address() as { port: number };
  process.env.ADJUTOR_BASE_URL = `http://127.0.0.1:${port}/v2`;
  process.env.ADJUTOR_API_KEY = 'karma-test-key';
  return { state, server };
});

const app = createApp();
const HOUR = 3_600_000;
let people = 0;

/** Resolves with the response, or with 'no answer' after the 5 seconds the README allows. */
const within5s = <T>(work: Promise<T>) =>
  Promise.race([work, new Promise<'no answer'>((resolve) => setTimeout(() => resolve('no answer'), 5_000))]);

const signup = (overrides: object = {}) => {
  people += 1;
  const body = {
    firstName: 'Ada',
    lastName: 'Obi',
    email: `ada${people}@example.ng`,
    phone: `0803${String(people).padStart(7, '0')}`,
    password: 'SuperSecret1',
    ...overrides,
  };
  return request(app)
    .post('/auth/signup')
    .send(body)
    .then((res) => res);
};

const apply = (token: string) =>
  request(app)
    .post('/loans')
    .set('Authorization', `Bearer ${token}`)
    .send({ principal: 60_000, tenureMonths: 3 })
    .then((res) => res);

const countRows = async (table: string) => (await db(table).select('id')).length;

describe('LP-109: Karma outages', () => {
  beforeEach(async () => {
    await resetDatabase();
    karma.state.mode = 'ok';
    karma.state.blacklist.clear();
  });
  afterEach(() => {
    clock.unfreeze();
    karma.state.open.forEach((res) => res.destroy());
  });
  afterAll(async () => {
    karma.server.close();
    await closeConnections();
  });

  it.each(['hang', 'drip'] as const)('answers a signup within 5 seconds when Karma stalls (%s)', async (mode) => {
    karma.state.mode = mode;
    const res = await within5s(signup());

    expect(res).toMatchObject({ status: 503, body: { error: { code: 'KARMA_UNAVAILABLE' } } });
    expect(await countRows('users')).toBe(0);
  }, 10_000);

  it('leaves no request to Karma running after it gives up', async () => {
    karma.state.mode = 'hang';
    await within5s(Promise.all([signup(), signup(), signup()]));

    await vi.waitFor(() => expect(karma.state.open.size).toBe(0), { timeout: 500 });
  }, 10_000);

  it.each(['error', 'nonsense'] as const)('does not open an account when Karma gives no real answer (%s)', async (mode) => {
    karma.state.mode = mode;
    const res = await signup();

    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('KARMA_UNAVAILABLE');
    expect(await countRows('users')).toBe(0);
  });

  it('keeps the Karma API key out of the logs', async () => {
    const logs = [vi.spyOn(logger, 'error'), vi.spyOn(logger, 'warn')];
    karma.state.mode = 'error';
    await signup();
    const written = JSON.stringify(logs.flatMap((log) => log.mock.calls));
    logs.forEach((log) => log.mockRestore());

    expect(written).toContain('karma');
    expect(written).not.toContain('karma-test-key');
  });

  it('still signs people up when Karma is slow but answers', async () => {
    karma.state.mode = 'slow';
    expect(await within5s(signup())).toMatchObject({ status: 201 });
  }, 10_000);

  it('rejects a signup when only the phone number is blacklisted', async () => {
    karma.state.blacklist.add('08031112222');
    expect((await signup({ phone: '08031112222' })).status).toBe(403);
  });

  it('does not lend on a Karma result more than an hour old', async () => {
    const email = 'later.fraud@example.ng';
    const start = Date.now();
    clock.freeze(new Date(start));
    const { token } = (await signup({ email })).body.data;
    karma.state.blacklist.add(email);
    clock.freeze(new Date(start + HOUR + 1));

    expect((await apply(token)).status).toBe(403);
    expect(await countRows('loans')).toBe(0);
  });

  it('does not lend when the phone number is blacklisted', async () => {
    const borrower = await createUserWithWallet(0);
    const { phone } = await db('users').where({ id: borrower.user.id }).first();
    karma.state.blacklist.add(phone);

    expect((await apply(borrower.token)).status).toBe(403);
    expect(await walletBalance(borrower.user.walletId)).toBe(0);
  });

  it('does not ask Karma again for someone who already has a loan', async () => {
    const borrower = await createUserWithWallet(0);
    expect((await apply(borrower.token)).status).toBe(201);
    const calls = karma.state.calls;

    expect((await apply(borrower.token)).status).toBe(409);
    expect((await apply(borrower.token)).status).toBe(409);
    expect(karma.state.calls).toBe(calls);
  });

  it('does not lend when Karma cannot be reached', async () => {
    const borrower = await createUserWithWallet(0);
    karma.state.mode = 'hang';
    const res = await within5s(apply(borrower.token));

    expect(res).toMatchObject({ status: 503, body: { error: { code: 'KARMA_UNAVAILABLE' } } });
    expect(await countRows('loans')).toBe(0);
  }, 10_000);
});
