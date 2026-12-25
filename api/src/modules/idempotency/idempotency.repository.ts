import { createHash, randomUUID } from 'node:crypto';
import { db, type Executor } from '../../db/knex';
import { clock } from '../../lib/clock';
import { AppError, ConflictError } from '../../lib/errors';

export const KEY_LIFETIME_MS = 24 * 60 * 60 * 1000;
// Longer than MySQL's 50 second lock wait, so a slow transfer is not mistaken for a crashed one.
export const CLAIM_LEASE_MS = 60 * 1000;
const MAX_CLAIM_ATTEMPTS = 5;

export interface StoredResponse {
  status: number;
  body: unknown;
}

export interface Claim {
  id: number;
  token: string;
}

interface IdempotencyRow {
  id: number;
  user_id: number;
  idempotency_key: string;
  claim_key: string | null;
  request_hash: string;
  response_status: number;
  response_body: unknown;
  claim_token: string | null;
  locked_until: Date | null;
  created_at: Date;
}

export function hashRequest(payload: unknown): string {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

function inProgressError(): ConflictError {
  return new ConflictError('IDEMPOTENCY_REQUEST_IN_PROGRESS', 'This request is still being processed. Try again shortly');
}

function replay(row: IdempotencyRow, requestHash: string): { stored: StoredResponse } {
  if (row.request_hash !== requestHash) {
    throw new AppError(422, 'IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was used with a different request');
  }
  const body = typeof row.response_body === 'string' ? JSON.parse(row.response_body) : row.response_body;
  return { stored: { status: row.response_status, body } };
}

function hasCode(error: unknown, code: string): boolean {
  return (error as { code?: string } | null)?.code === code;
}

/** Reserves the key before any money moves, or returns the response already stored for it. */
export async function claimKey(
  userId: number,
  key: string,
  requestHash: string,
): Promise<{ claim: Claim } | { stored: StoredResponse }> {
  for (let attempt = 0; attempt < MAX_CLAIM_ATTEMPTS; attempt += 1) {
    const now = clock.now();
    const expiredBefore = new Date(now.getTime() - KEY_LIFETIME_MS);
    const token = randomUUID();
    const lockedUntil = new Date(now.getTime() + CLAIM_LEASE_MS);

    try {
      const { code, message } = inProgressError();
      const [id] = await db('idempotency_keys').insert({
        user_id: userId,
        idempotency_key: key,
        request_hash: requestHash,
        // The previous API version replays whatever is stored, so the placeholder is the 409 it should send.
        response_status: 409,
        response_body: JSON.stringify({ error: { code, message } }),
        claim_key: key,
        claim_token: token,
        locked_until: lockedUntil,
        created_at: now,
      });
      const claim = { id: Number(id), token };

      const legacy = await findUnclaimedResponse(userId, key, expiredBefore);
      if (legacy) {
        await releaseClaim(claim);
        return replay(legacy, requestHash);
      }
      return { claim };
    } catch (error) {
      if (hasCode(error, 'ER_LOCK_DEADLOCK')) {
        continue;
      }
      if (!hasCode(error, 'ER_DUP_ENTRY')) {
        throw error;
      }
    }

    const existing = await db<IdempotencyRow>('idempotency_keys').where({ user_id: userId, claim_key: key }).first();
    if (!existing) {
      continue;
    }
    if (existing.created_at <= expiredBefore) {
      await db('idempotency_keys').where({ id: existing.id }).update({ claim_key: null });
      continue;
    }
    if (!existing.locked_until || existing.request_hash !== requestHash) {
      return replay(existing, requestHash);
    }
    if (existing.locked_until > now) {
      throw inProgressError();
    }

    // The holder stopped without finishing. Changing the token stops it from committing late.
    const takenOver = await db('idempotency_keys')
      .where({ id: existing.id, claim_token: existing.claim_token })
      .whereNotNull('locked_until')
      .update({ claim_token: token, locked_until: lockedUntil });
    if (takenOver === 1) {
      return { claim: { id: existing.id, token } };
    }
  }
  throw inProgressError();
}

/** Responses saved by the previous API version, which does not reserve keys. */
function findUnclaimedResponse(userId: number, key: string, expiredBefore: Date) {
  return db<IdempotencyRow>('idempotency_keys')
    .where({ user_id: userId, idempotency_key: key })
    .whereRaw('idempotency_key = ? COLLATE utf8mb4_bin', [key])
    .whereNull('claim_key')
    .where('created_at', '>', expiredBefore)
    .orderBy('id', 'desc')
    .first();
}

/** Run inside the transaction that moves the money, so the two commit or roll back together. */
export async function completeClaim(claim: Claim, response: StoredResponse, conn: Executor): Promise<void> {
  const updated = await conn('idempotency_keys')
    .where({ id: claim.id, claim_token: claim.token })
    .whereNotNull('locked_until')
    .update({
      response_status: response.status,
      response_body: JSON.stringify(response.body),
      locked_until: null,
    });
  if (updated !== 1) {
    throw inProgressError();
  }
}

/** Lets the key be used again. Does nothing once a response has been stored. */
export async function releaseClaim(claim: Claim): Promise<void> {
  await db('idempotency_keys')
    .where({ id: claim.id, claim_token: claim.token })
    .whereNotNull('locked_until')
    .delete();
}
