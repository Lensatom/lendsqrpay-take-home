import type { AuthenticatedUser } from '../modules/auth/auth.types';

declare global {
  namespace Express {
    interface Request {
      id: string;
      /** The bytes as received. Kept for /webhooks only, to check signatures. */
      rawBody?: Buffer;
      user?: AuthenticatedUser;
      validated?: Partial<Record<'body' | 'query' | 'params', unknown>>;
    }
  }
}

export {};
