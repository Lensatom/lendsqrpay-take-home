import axios, { isAxiosError, isCancel } from 'axios';
import { config } from '../../config';
import { clock } from '../../lib/clock';
import { KarmaUnavailableError } from '../../lib/errors';
import { logger } from '../../lib/logger';

export interface KarmaResult {
  identity: string;
  blacklisted: boolean;
  reason: string | null;
  checkedAt: string;
}

interface KarmaResponse {
  status: string;
  message: string;
  data?: { karma_identity: string; reason: string | null } | null;
}

// Signup must respond within 5 seconds, including its own database work and password hashing.
const DEADLINE_MS = 3_000;

const http = axios.create({
  baseURL: config.adjutor.baseUrl,
  headers: { Authorization: `Bearer ${config.adjutor.apiKey}`, Accept: 'application/json' },
  maxContentLength: 100_000,
  validateStatus: (status) => status === 200 || status === 404,
});

/**
 * Asks Karma every time: results are not kept, so a lending decision never uses an old one.
 * Throws KarmaUnavailableError unless Karma gives a clear answer.
 */
export async function checkKarma(identity: string): Promise<KarmaResult> {
  const checkedAt = clock.now().toISOString();
  try {
    const response = await http.get<KarmaResponse>(`/verification/karma/${encodeURIComponent(identity)}`, {
      // Limits the whole call. Axios's own timeout can be kept alive by a response that trickles in.
      signal: AbortSignal.timeout(DEADLINE_MS),
    });
    const body = response.data;
    const understood =
      typeof body === 'object' && body !== null && (response.status === 404 ? 'status' in body : body.status === 'success');
    if (!understood) {
      logger.error({ status: response.status }, 'karma sent an unexpected response');
      throw new KarmaUnavailableError();
    }
    const record = response.status === 200 ? (body.data ?? null) : null;
    return { identity, blacklisted: record !== null, reason: record?.reason ?? null, checkedAt };
  } catch (error) {
    if (error instanceof KarmaUnavailableError) {
      throw error;
    }
    // The error object itself holds the request headers, including the API key, so it is not logged.
    logger.error(
      {
        code: isCancel(error) ? 'TIMEOUT' : isAxiosError(error) ? error.code : 'UNKNOWN',
        status: isAxiosError(error) ? error.response?.status : undefined,
      },
      'karma lookup failed',
    );
    throw new KarmaUnavailableError();
  }
}
