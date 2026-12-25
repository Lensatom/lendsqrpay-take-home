import { Router } from 'express';
import { requireWebhookSecret } from '../../config';
import { input, validate } from '../../middleware/validate';
import { fundingWebhookSchema } from './funding.schemas';
import { processFundingEvent } from './funding.service';
import { verifySignature } from './verify-signature';

export const webhookRouter = Router();

webhookRouter.use(verifySignature(requireWebhookSecret()));

webhookRouter.post('/funding', validate('body', fundingWebhookSchema), async (req, res) => {
  const outcome = await processFundingEvent(input(req, 'body', fundingWebhookSchema));
  res.status(200).json({ received: true, outcome });
});
