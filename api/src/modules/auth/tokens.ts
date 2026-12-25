import jwt, { type SignOptions } from 'jsonwebtoken';
import { config, requireJwtSecret } from '../../config';
import type { AuthenticatedUser } from './auth.types';

const jwtSecret = requireJwtSecret();

interface TokenClaims {
  sub: string;
  wid: number;
  email: string;
}

export function signAccessToken(user: AuthenticatedUser): string {
  const claims: TokenClaims = { sub: String(user.id), wid: user.walletId, email: user.email };
  return jwt.sign(claims, jwtSecret, {
    expiresIn: config.auth.jwtExpiresIn as SignOptions['expiresIn'],
    issuer: 'lendsqrpay',
  });
}

export function verifyAccessToken(token: string): AuthenticatedUser {
  const claims = jwt.verify(token, jwtSecret, { issuer: 'lendsqrpay' }) as TokenClaims;
  return { id: Number(claims.sub), walletId: claims.wid, email: claims.email };
}
