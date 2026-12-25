'use client';

import { useRef } from 'react';
import { ApiError } from '@/lib/api-client';

const isInProgress = (error: Error) => error instanceof ApiError && error.code === 'IDEMPOTENCY_REQUEST_IN_PROGRESS';

// After these answers the server will repeat the same refusal for this key, so trying again needs a new one.
const isFinalRefusal = (error: Error) =>
  error instanceof ApiError &&
  error.status >= 400 &&
  error.status < 500 &&
  error.status !== 401 &&
  error.status !== 429 &&
  !isInProgress(error);

/** For requests that move money. Pass `retryInProgress` to the mutation, and call `settled` when it ends. */
export function useAttemptKey() {
  // Kept until the outcome is known, so a retry after a dropped connection is recognised as the same request.
  const attempt = useRef<{ key: string; body: string } | null>(null);

  return {
    keyFor(values: unknown): string {
      const body = JSON.stringify(values);
      if (attempt.current?.body !== body) {
        attempt.current = { key: crypto.randomUUID(), body };
      }
      return attempt.current.key;
    },
    settled(error: Error | null): void {
      if (!error || isFinalRefusal(error)) {
        attempt.current = null;
      }
    },
    retryInProgress: {
      retry: (failures: number, error: Error) => isInProgress(error) && failures < 5,
      retryDelay: 1_000,
    },
  };
}
