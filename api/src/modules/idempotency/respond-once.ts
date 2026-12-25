import type { Request, Response } from 'express';
import type { Knex } from 'knex';
import { z } from 'zod';
import { db } from '../../db/knex';
import { AppError, errorBody, ValidationError } from '../../lib/errors';
import { logger } from '../../lib/logger';
import { requireUser } from '../../middleware/authenticate';
import { claimKey, completeClaim, hashRequest, releaseClaim } from './idempotency.repository';

const idempotencyKeySchema = z
  .string()
  .trim()
  .min(8)
  .max(100)
  .regex(/^[\w-]+$/, 'Idempotency-Key may only contain letters, digits, underscores and hyphens');

export type SaveResult<T> = (result: T, trx: Knex.Transaction) => Promise<void>;

/**
 * Answers with 201 and the result of `work`, or repeats the first answer given for this Idempotency-Key.
 * `payload` is what makes two requests the same. `work` must call `save` in the transaction that moves the money.
 */
export async function respondOnce<T>(
  req: Request,
  res: Response,
  payload: unknown,
  work: (save: SaveResult<T>) => Promise<T>,
): Promise<void> {
  const parsedKey = idempotencyKeySchema.safeParse(req.header('idempotency-key'));
  if (!parsedKey.success) {
    throw new ValidationError([{ path: 'Idempotency-Key', message: 'A valid Idempotency-Key header is required' }]);
  }

  const outcome = await claimKey(requireUser(req).id, parsedKey.data, hashRequest(payload));
  if ('stored' in outcome) {
    res.setHeader('Idempotent-Replayed', 'true');
    res.status(outcome.stored.status).json(outcome.stored.body);
    return;
  }

  const { claim } = outcome;
  try {
    const result = await work((value, trx) => completeClaim(claim, { status: 201, body: { data: value } }, trx));
    res.status(201).json({ data: result });
  } catch (error) {
    if (error instanceof AppError && error.status < 500 && error.code !== 'IDEMPOTENCY_REQUEST_IN_PROGRESS') {
      await completeClaim(claim, { status: error.status, body: errorBody(error, req.id) }, db);
    } else {
      await releaseClaim(claim).catch((releaseError) =>
        logger.warn({ err: releaseError }, 'idempotency claim not released, it will expire'),
      );
    }
    throw error;
  }
}
