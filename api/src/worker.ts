import { config } from './config';
import { db } from './db/knex';
import { logger } from './lib/logger';
import { msUntilNextBusinessDay } from './lib/dates';
import { accrueLateFees } from './jobs/accrue-late-fees';
import { markOverdueLoans } from './jobs/mark-overdue-loans';
import { runAutoRepay } from './modules/auto-repay/auto-repay.runner';

async function sweep(): Promise<void> {
  for (const job of [markOverdueLoans, accrueLateFees]) {
    try {
      await job();
    } catch (error) {
      logger.error({ err: error, job: job.name }, 'scheduled job failed');
    }
  }
}

let stopping = false;

/** Looks for due attempts every couple of seconds, separately from the sweep, so a long sweep cannot delay 08:00. */
async function autoRepayLoop(): Promise<void> {
  while (!stopping) {
    try {
      const finished = await runAutoRepay(() => stopping);
      if (finished > 0) {
        logger.info({ finished }, 'auto-repay attempts finished');
      }
    } catch (error) {
      logger.error({ err: error }, 'auto-repay run failed');
    }
    await new Promise((resolve) => setTimeout(resolve, config.autoRepay.pollMs));
  }
}

async function main(): Promise<void> {
  await db.raw('SELECT 1');
  logger.info({ intervalMs: config.jobs.overdueSweepIntervalMs }, 'worker started');

  // Also runs as each Lagos day begins, because that is when loans become late and the day's fee is due.
  let timer: NodeJS.Timeout | undefined;
  const run = async (): Promise<void> => {
    await sweep();
    if (stopping) {
      return;
    }
    timer = setTimeout(run, Math.min(config.jobs.overdueSweepIntervalMs, msUntilNextBusinessDay()));
  };
  const loops: Promise<void>[] = [];
  const shutdown = async (signal: string) => {
    if (stopping) {
      return;
    }
    stopping = true;
    logger.info({ signal }, 'worker shutting down');
    clearTimeout(timer);
    // Lets the current batch finish. If it cannot, the database undoes it and another worker takes over.
    await Promise.race([Promise.allSettled(loops), new Promise((resolve) => setTimeout(resolve, 8_000))]);
    await db.destroy();
    process.exit(0);
  };

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));

  loops.push(run());
  if (config.autoRepay.enabled) {
    loops.push(autoRepayLoop());
  }
}

main().catch((error) => {
  logger.fatal({ err: error }, 'worker failed to start');
  process.exit(1);
});
