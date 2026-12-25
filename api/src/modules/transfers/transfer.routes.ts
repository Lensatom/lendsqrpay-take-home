import { Router } from 'express';
import { db } from '../../db/knex';
import { AppError, errorBody, ValidationError } from '../../lib/errors';
import { logger } from '../../lib/logger';
import { requireUser } from '../../middleware/authenticate';
import { rateLimit } from '../../middleware/rate-limit';
import { toValidationError } from '../../middleware/validate';
import { claimKey, completeClaim, hashRequest, releaseClaim } from '../idempotency/idempotency.repository';
import { createTransferSchema, idempotencyKeySchema } from './transfer.schemas';
import { createTransfer } from './transfer.service';

export const transferRouter = Router();

transferRouter.post(
  '/',
  rateLimit({ name: 'transfers', limit: 30, windowSeconds: 60, key: (req) => String(req.user?.id) }),
  async (req, res) => {
    const user = requireUser(req);
    const parsedKey = idempotencyKeySchema.safeParse(req.header('idempotency-key'));
    if (!parsedKey.success) {
      throw new ValidationError([{ path: 'Idempotency-Key', message: 'A valid Idempotency-Key header is required' }]);
    }
    // Validated here rather than in middleware because validation errors are replayed too.
    const body = createTransferSchema.safeParse(req.body);
    const requestHash = hashRequest(body.success ? body.data : (req.body ?? null));

    const outcome = await claimKey(user.id, parsedKey.data, requestHash);
    if ('stored' in outcome) {
      res.setHeader('Idempotent-Replayed', 'true');
      res.status(outcome.stored.status).json(outcome.stored.body);
      return;
    }

    const { claim } = outcome;
    try {
      if (!body.success) {
        throw toValidationError(body.error);
      }
      const receipt = await createTransfer(user, body.data, (result, trx) =>
        completeClaim(claim, { status: 201, body: { data: result } }, trx),
      );
      res.status(201).json({ data: receipt });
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
  },
);
