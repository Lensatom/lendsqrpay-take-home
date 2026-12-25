/**
 * Measures the 08:00 run: 20,000 instalments due today, collected by two real worker processes, one of
 * which is killed part of the way through and replaced. Then it checks that every kobo adds up.
 *
 *   docker compose exec -e DB_HOST=mysql api npm run measure:auto-repay
 *
 * It erases the database it uses, so it accepts only one whose name ends in _test.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { createMigrationSource } from '../../src/db/migration-source';
import { db } from '../../src/db/knex';

const LOANS = Number(process.env.LOANS ?? 20_000);
const WORKERS = 2;
const LIMIT_SECONDS = 15 * 60;
const CLOCK_START = '2030-06-10T07:59:50+01:00';
const TABLES = [
  'notifications', 'auto_repay_attempts', 'auto_repay_settings', 'late_fee_charges', 'idempotency_keys',
  'funding_events', 'repayments', 'transfers', 'ledger_entries', 'loans', 'wallets', 'users',
];
const root = path.resolve(__dirname, '../..');
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const one = async (sql: string) => ((await db.raw(sql))[0] as Record<string, number>[])[0] as Record<string, number>;

async function prepare(): Promise<void> {
  await db.migrate.latest({ migrationSource: createMigrationSource(path.join(root, 'src/db/migrations')) });
  await db.transaction(async (trx) => {
    await trx.raw('SET FOREIGN_KEY_CHECKS = 0');
    for (const table of TABLES) {
      await trx.raw('TRUNCATE TABLE ??', [table]);
    }
    await trx.raw('SET FOREIGN_KEY_CHECKS = 1');
  });

  const created_at = new Date('2030-05-10T11:00:00Z');
  const instalment = (number: number, dueDate: string) => ({
    number, dueDate, principal: 20_000, interest: 3_000, amount: 23_000, amountPaid: 0, status: 'pending', paidAt: null,
  });
  const schedule = JSON.stringify([instalment(1, '2030-06-10'), instalment(2, '2030-07-10'), instalment(3, '2030-08-10')]);
  // Of every ten wallets, seven can pay in full, two in part and one is empty.
  const balance = (id: number) => (id % 10 < 7 ? 50_000 : id % 10 < 9 ? 7_500.25 : 0);

  for (let start = 1; start <= LOANS; start += 1_000) {
    const ids = Array.from({ length: Math.min(1_000, LOANS - start + 1) }, (_, index) => start + index);
    await db('users').insert(
      ids.map((id) => ({
        id, first_name: 'Load', last_name: `Test${id}`, email: `load${id}@example.ng`,
        phone: `080${String(id).padStart(8, '0')}`, password_hash: 'not-used', created_at,
      })),
    );
    await db('wallets').insert(
      ids.map((id) => ({ id, user_id: id, account_number: String(9_600_000_000 + id), balance: balance(id), created_at })),
    );
    const funded = ids.filter((id) => balance(id) > 0);
    await db('ledger_entries').insert(
      funded.map((id) => ({
        wallet_id: id, direction: 'credit', amount: balance(id), category: 'funding', reference: `LOAD-${id}`, created_at,
      })),
    );
    await db('loans').insert(
      ids.map((id) => ({
        id, reference: `LN-LOAD-${id}`, user_id: id, wallet_id: id, principal: 60_000, interest_rate: 0.05,
        interest: 9_000, total_repayable: 69_000, tenure_months: 3, status: 'active', schedule,
        next_due_date: '2030-06-10', disbursed_at: created_at, created_at,
      })),
    );
    await db('auto_repay_settings').insert(
      ids.map((id) => ({
        loan_id: id, enabled: true, next_attempt_at: new Date('2030-06-10T07:00:00Z'), created_at, updated_at: created_at,
      })),
    );
  }
}

function startWorker(name: string): ChildProcess {
  const worker = spawn(path.join(root, 'node_modules/.bin/tsx'), ['src/worker.ts'], {
    cwd: root,
    detached: true,
    stdio: ['ignore', 'ignore', 'inherit'],
    env: { ...process.env, AUTO_REPAY_ENABLED: 'true', LOG_LEVEL: 'fatal', CLOCK_START },
  });
  console.log(`started ${name}`);
  return worker;
}

/** Signals the whole process group: tsx runs the worker in a child process. */
function signal(worker: ChildProcess, name: NodeJS.Signals): void {
  if (worker.pid && worker.exitCode === null && worker.signalCode === null) {
    process.kill(-worker.pid, name);
  }
}

/**
 * Kills the worker while it holds unfinished attempts, and returns how many. It is paused first: attempts
 * that stay unfinished while the other worker carries on can only be its own.
 */
async function killWhileBusy(worker: ChildProcess): Promise<number> {
  for (;;) {
    signal(worker, 'SIGSTOP');
    const unfinished: number[] = await db('auto_repay_attempts').whereNull('result').pluck('id');
    await sleep(1_000);
    const held: number[] = await db('auto_repay_attempts').whereIn('id', unfinished).whereNull('result').pluck('id');
    if (held.length > 0) {
      signal(worker, 'SIGKILL');
      return held.length;
    }
    signal(worker, 'SIGCONT');
    await sleep(50);
  }
}

async function main(): Promise<void> {
  if (!process.env.DB_NAME?.endsWith('_test')) {
    throw new Error('Set DB_NAME to a database whose name ends in _test. Everything in it is erased.');
  }
  console.log(`preparing ${LOANS} loans with an instalment due today`);
  await prepare();

  const workers = Array.from({ length: WORKERS }, (_, index) => startWorker(`worker ${index + 1}`));
  let firstSeen = 0;
  let crashed = false;
  let abandoned = 0;
  let left = LOANS;
  try {
    for (;;) {
      await sleep(250);
      const row = await one('SELECT COUNT(*) started, COUNT(result) finished FROM auto_repay_attempts');
      if (!firstSeen && Number(row.started) > 0) {
        firstSeen = Date.now();
        console.log('08:00: the first attempts started');
      }
      if (!crashed && Number(row.finished) > LOANS / 3) {
        crashed = true;
        abandoned = await killWhileBusy(workers[0] as ChildProcess);
        console.log(`killed worker 1 after about ${row.finished} attempts, while it held ${abandoned} unfinished ones`);
        workers[0] = startWorker('a replacement');
      }
      left = LOANS - Number(row.finished);
      if (left === 0) {
        break;
      }
      if (firstSeen && Date.now() - firstSeen > LIMIT_SECONDS * 1_000) {
        throw new Error(`${left} attempts were not finished in 15 minutes`);
      }
    }
  } finally {
    workers.forEach((worker) => signal(worker, 'SIGKILL'));
  }
  const seconds = (Date.now() - firstSeen) / 1_000;

  const checks = await one(`
    SELECT
      (SELECT COUNT(*) FROM auto_repay_attempts) AS attempts,
      (SELECT COUNT(*) FROM auto_repay_attempts WHERE tries > 1) AS taken_over,
      (SELECT COUNT(*) FROM (SELECT loan_id FROM auto_repay_attempts GROUP BY loan_id HAVING COUNT(*) <> 1) x) AS loans_not_tried_once,
      (SELECT COUNT(*) FROM (SELECT loan_id FROM repayments GROUP BY loan_id HAVING COUNT(*) > 1) x) AS loans_charged_twice,
      (SELECT ABS(SUM(amount_collected) - (SELECT SUM(amount) FROM repayments)) FROM auto_repay_attempts) AS attempts_minus_repayments,
      (SELECT COUNT(*) FROM (
        SELECT w.id, w.balance FROM wallets w LEFT JOIN ledger_entries l ON l.wallet_id = w.id
        GROUP BY w.id, w.balance HAVING w.balance <> COALESCE(SUM(IF(l.direction = 'credit', l.amount, -l.amount)), 0)) x) AS wallets_not_matching_ledger,
      (SELECT COUNT(*) FROM loans l LEFT JOIN repayments r ON r.loan_id = l.id
        WHERE l.amount_paid <> COALESCE(r.amount, 0) OR l.amount_paid <> JSON_EXTRACT(l.schedule, '$[0].amountPaid')) AS loans_not_matching_repayments,
      (SELECT COUNT(*) FROM notifications) AS notifications,
      (SELECT SUM(amount) FROM repayments) AS collected
  `);
  // Seven tenths pay 23,000 and two tenths pay all they have.
  const expected = Array.from({ length: LOANS }, (_, index) => (index + 1) % 10).reduce(
    (total, digit) => total + (digit < 7 ? 2_300_000 : digit < 9 ? 750_025 : 0),
    0,
  ) / 100;
  console.table({ ...checks, expected, abandoned });
  console.log(`${LOANS} attempts in ${seconds.toFixed(1)} s (${Math.round(LOANS / seconds)} a second); the limit is ${LIMIT_SECONDS} s`);

  const correct =
    abandoned > 0 &&
    Number(checks.taken_over) >= abandoned &&
    Number(checks.attempts) === LOANS &&
    Number(checks.notifications) === LOANS &&
    Number(checks.collected) === expected &&
    ['loans_not_tried_once', 'loans_charged_twice', 'attempts_minus_repayments', 'wallets_not_matching_ledger', 'loans_not_matching_repayments']
      .every((name) => Number(checks[name]) === 0);
  console.log(correct ? 'Every check passed' : 'SOMETHING IS WRONG');
  process.exitCode = correct ? 0 : 1;
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => db.destroy());
