'use client';

import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useRef } from 'react';
import { api, ApiError } from '@/lib/api-client';
import type { TransferReceipt } from '@/lib/types';

export interface TransferValues {
  accountNumber: string;
  amount: number;
  narration?: string;
}

const isInProgress = (error: Error) => error instanceof ApiError && error.code === 'IDEMPOTENCY_REQUEST_IN_PROGRESS';

// After these answers the server will repeat the same refusal for this key, so trying again needs a new one.
const isFinalRefusal = (error: Error) =>
  error instanceof ApiError &&
  error.status >= 400 &&
  error.status < 500 &&
  error.status !== 401 &&
  error.status !== 429 &&
  !isInProgress(error);

export function useTransfer() {
  const queryClient = useQueryClient();
  // Kept until the outcome is known, so a retry after a dropped connection is recognised as the same transfer.
  const attempt = useRef<{ key: string; body: string } | null>(null);

  return useMutation({
    mutationFn: async (values: TransferValues) => {
      const body = JSON.stringify(values);
      if (attempt.current?.body !== body) {
        attempt.current = { key: crypto.randomUUID(), body };
      }
      const response = await api.post<{ data: TransferReceipt }>('/wallet/transfers', values, {
        headers: { 'Idempotency-Key': attempt.current.key },
        retries: 2,
      });
      return response.data;
    },
    retry: (failures, error) => isInProgress(error) && failures < 5,
    retryDelay: 1_000,
    onSuccess: () => {
      attempt.current = null;
      void queryClient.invalidateQueries({ queryKey: ['wallet'] });
      void queryClient.invalidateQueries({ queryKey: ['transactions'] });
    },
    onError: (error) => {
      if (isFinalRefusal(error)) {
        attempt.current = null;
      }
    },
  });
}
