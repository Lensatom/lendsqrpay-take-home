import { Router } from 'express';
import { authenticate, requireUser } from '../../middleware/authenticate';
import { rateLimit } from '../../middleware/rate-limit';
import { input, validate } from '../../middleware/validate';
import { respondOnce } from '../idempotency/respond-once';
import { repayLoan, type RepaymentReceipt } from '../repayments/repayment.service';
import { applyForLoanSchema, loanIdParamsSchema, repaymentSchema } from './loan.schemas';
import * as loanService from './loan.service';

export const loanRouter = Router();

loanRouter.use(authenticate);

loanRouter.get('/', async (req, res) => {
  res.json({ data: await loanService.listLoans(requireUser(req)) });
});

loanRouter.post(
  '/',
  rateLimit({ name: 'loan-apply', limit: 5, windowSeconds: 60, key: (req) => String(req.user?.id) }),
  validate('body', applyForLoanSchema),
  async (req, res) => {
    const loan = await loanService.applyForLoan(requireUser(req), input(req, 'body', applyForLoanSchema));
    res.status(201).json({ data: loan });
  },
);

loanRouter.get('/:id', validate('params', loanIdParamsSchema), async (req, res) => {
  const { id } = input(req, 'params', loanIdParamsSchema);
  res.json({ data: await loanService.getLoan(requireUser(req), id) });
});

loanRouter.post(
  '/:id/repayments',
  validate('params', loanIdParamsSchema),
  validate('body', repaymentSchema),
  async (req, res) => {
    const { id } = input(req, 'params', loanIdParamsSchema);
    const user = requireUser(req);
    const body = input(req, 'body', repaymentSchema);
    // Optional, because mobile version 3 does not send a key.
    if (req.header('idempotency-key') === undefined) {
      res.status(201).json({ data: await repayLoan(user, id, body) });
      return;
    }
    await respondOnce<RepaymentReceipt>(req, res, { repayLoan: id, ...body }, (save) => repayLoan(user, id, body, save));
  },
);
