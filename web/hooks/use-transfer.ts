'use client';

import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useAttemptKey } from '@/hooks/use-attempt-key';
import { api } from '@/lib/api-client';
import type { TransferReceipt } from '@/lib/types';

export interface TransferValues {
  accountNumber: string;
  amount: number;
  narration?: string;
}

export function useTransfer() {
  const queryClient = useQueryClient();
  const attempt = useAttemptKey();

  return useMutation({
    mutationFn: async (values: TransferValues) =>
      (
        await api.post<{ data: TransferReceipt }>('/wallet/transfers', values, {
          headers: { 'Idempotency-Key': attempt.keyFor(values) },
          retries: 2,
        })
      ).data,
    ...attempt.retryInProgress,
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['wallet'] });
      void queryClient.invalidateQueries({ queryKey: ['transactions'] });
    },
    onSettled: (_receipt, error) => attempt.settled(error),
  });
}
