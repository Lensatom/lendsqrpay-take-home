import { createHmac, timingSafeEqual } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { UnauthorizedError } from '../../lib/errors';
import { logger } from '../../lib/logger';

/** Refuses messages without a valid `X-Provider-Signature: sha512=<hex>`, an HMAC of the raw body. */
export function verifySignature(secret: string | null) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    if (secret === null || isSignedWith(secret, req)) {
      next();
      return;
    }
    logger.warn({ requestId: req.id, ip: req.ip }, 'webhook refused: missing or wrong signature');
    next(new UnauthorizedError('Invalid signature'));
  };
}

function isSignedWith(secret: string, req: Request): boolean {
  const hex = /^sha512=([0-9a-f]{128})$/i.exec(req.header('x-provider-signature') ?? '')?.[1];
  if (!hex || !req.rawBody) {
    return false;
  }
  return timingSafeEqual(Buffer.from(hex, 'hex'), createHmac('sha512', secret).update(req.rawBody).digest());
}
