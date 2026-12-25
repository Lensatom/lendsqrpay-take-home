import { Router } from 'express';
import { requireUser } from '../../middleware/authenticate';
import { rateLimit } from '../../middleware/rate-limit';
import { toValidationError } from '../../middleware/validate';
import { respondOnce } from '../idempotency/respond-once';
import { createTransferSchema } from './transfer.schemas';
import { createTransfer, type TransferReceipt } from './transfer.service';

export const transferRouter = Router();

transferRouter.post(
  '/',
  rateLimit({ name: 'transfers', limit: 30, windowSeconds: 60, key: (req) => String(req.user?.id) }),
  async (req, res) => {
    const user = requireUser(req);
    // Validated here rather than in middleware because validation errors are replayed too.
    const body = createTransferSchema.safeParse(req.body);
    await respondOnce<TransferReceipt>(req, res, body.success ? body.data : (req.body ?? null), async (save) => {
      if (!body.success) {
        throw toValidationError(body.error);
      }
      return createTransfer(user, body.data, save);
    });
  },
);
