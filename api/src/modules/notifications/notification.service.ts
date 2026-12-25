import type { Knex } from 'knex';
import { db } from '../../db/knex';
import { clock } from '../../lib/clock';
import { logger } from '../../lib/logger';
import type { AuthenticatedUser } from '../auth/auth.types';

const MAX_LISTED = 100;

export interface Notification {
  userId: number;
  loanId: number;
  attemptId: number;
  title: string;
  message: string;
}

/** Saved with the money it describes, so a borrower is told exactly once. */
export async function saveNotification(trx: Knex.Transaction, notification: Notification): Promise<void> {
  await trx('notifications').insert({
    user_id: notification.userId,
    loan_id: notification.loanId,
    auto_repay_attempt_id: notification.attemptId,
    title: notification.title,
    message: notification.message,
    created_at: clock.now(),
  });
}

/** Email, SMS or push. Called after the commit, so a slow or failing provider never holds a wallet lock. */
export interface MessageChannel {
  send(notification: Notification): Promise<void>;
}

/** Stands in for a real provider. */
export const logChannel: MessageChannel = {
  async send({ userId, attemptId }) {
    logger.debug({ userId, attemptId }, 'message would be sent by email or SMS');
  },
};

export async function listNotifications(user: AuthenticatedUser) {
  const rows = await db('notifications')
    .where({ user_id: user.id })
    .orderBy([
      { column: 'created_at', order: 'desc' },
      { column: 'id', order: 'desc' },
    ])
    .limit(MAX_LISTED);
  return rows.map((row) => ({
    id: row.id,
    title: row.title,
    message: row.message,
    loanId: row.loan_id,
    createdAt: row.created_at,
  }));
}
