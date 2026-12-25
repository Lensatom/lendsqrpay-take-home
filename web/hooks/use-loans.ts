'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useAttemptKey } from '@/hooks/use-attempt-key';
import { autoRepayInterval } from '@/hooks/use-auto-repay';
import { api } from '@/lib/api-client';
import type { LoanDetail, LoanSummary } from '@/lib/types';

const loanKey = (loanId: number) => ['loan', loanId] as const;

export function useLoans() {
  return useQuery({
    queryKey: ['loans'],
    queryFn: async () => (await api.get<{ data: LoanSummary[] }>('/loans')).data,
  });
}

export function useLoan(loanId: number) {
  return useQuery({
    queryKey: loanKey(loanId),
    queryFn: async ({ signal }) => (await api.get<{ data: LoanDetail }>(`/loans/${loanId}`, { signal })).data,
    staleTime: 0,
    // An attempt can start at any slot, so keep looking while Auto-repay is on, and closely during an attempt.
    refetchInterval: ({ state }) => autoRepayInterval(state.data?.autoRepay),
  });
}

export function useApplyForLoan() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (values: { principal: number; tenureMonths: number }) =>
      (await api.post<{ data: LoanDetail }>('/loans', values)).data,
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['loans'] });
      void queryClient.invalidateQueries({ queryKey: ['wallet'] });
      void queryClient.invalidateQueries({ queryKey: ['transactions'] });
    },
  });
}

export function useRepayLoan(loanId: number) {
  const queryClient = useQueryClient();
  const attempt = useAttemptKey();
  return useMutation({
    mutationFn: async (amount: number) =>
      (
        await api.post<{ data: { reference: string; amount: number; loan: LoanDetail } }>(
          `/loans/${loanId}/repayments`,
          { amount },
          { headers: { 'Idempotency-Key': attempt.keyFor({ loanId, amount }) }, retries: 2 },
        )
      ).data,
    ...attempt.retryInProgress,
    onSuccess: (result) =>
      // The answer to a repayment has no Auto-repay details, so keep the ones on screen until the refresh.
      queryClient.setQueryData<LoanDetail>(loanKey(loanId), (current) => ({ ...current, ...result.loan })),
    // After a failure too: if the connection dropped, the money may already have moved.
    onSettled: (_result, error) => {
      attempt.settled(error);
      for (const queryKey of [loanKey(loanId), ['loans'], ['wallet'], ['transactions']]) {
        void queryClient.invalidateQueries({ queryKey });
      }
    },
  });
}
