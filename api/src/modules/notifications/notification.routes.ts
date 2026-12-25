import { Router } from 'express';
import { authenticate, requireUser } from '../../middleware/authenticate';
import { listNotifications } from './notification.service';

export const notificationRouter = Router();

notificationRouter.get('/', authenticate, async (req, res) => {
  res.json({ data: await listNotifications(requireUser(req)) });
});
