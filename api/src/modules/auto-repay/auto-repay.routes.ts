import { Router } from 'express';
import { z } from 'zod';
import { authenticate, requireUser } from '../../middleware/authenticate';
import { input, validate } from '../../middleware/validate';
import { loanIdParamsSchema } from '../loans/loan.schemas';
import { listAttempts, setAutoRepay } from './auto-repay.service';

const setAutoRepaySchema = z.object({ enabled: z.boolean() });

export const autoRepayRouter = Router();

autoRepayRouter.put(
  '/:id/auto-repay',
  authenticate,
  validate('params', loanIdParamsSchema),
  validate('body', setAutoRepaySchema),
  async (req, res) => {
    const { id } = input(req, 'params', loanIdParamsSchema);
    const { enabled } = input(req, 'body', setAutoRepaySchema);
    res.json({ data: await setAutoRepay(requireUser(req), id, enabled) });
  },
);

autoRepayRouter.get(
  '/:id/auto-repay/attempts',
  authenticate,
  validate('params', loanIdParamsSchema),
  async (req, res) => {
    const { id } = input(req, 'params', loanIdParamsSchema);
    res.json({ data: await listAttempts(requireUser(req), id) });
  },
);
