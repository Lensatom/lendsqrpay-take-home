'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import { api } from '@/lib/api-client';
import type { AppNotification, AttemptInProgress, AutoRepay, AutoRepayAttempt, NextAttempt } from '@/lib/types';

const DURING_ATTEMPT_MS = 2_000;
const WHILE_ON_MS = 10_000;

export function autoRepayInterval(autoRepay: AutoRepay | undefined): number | false {
  if (autoRepay?.inProgress) {
    return DURING_ATTEMPT_MS;
  }
  return autoRepay?.enabled ? WHILE_ON_MS : false;
}

export function useSetAutoRepay(loanId: number) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (enabled: boolean) =>
      (
        await api.put<{ data: { enabled: boolean; nextAttempt: NextAttempt | null } }>(`/loans/${loanId}/auto-repay`, {
          enabled,
        })
      ).data,
    // After a failure too: if the connection dropped, the change may already be saved.
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['loan', loanId] }),
  });
}

export function useAutoRepayAttempts(loanId: number, inProgress: AttemptInProgress | null) {
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: ['auto-repay-attempts', loanId],
    queryFn: async ({ signal }) =>
      (await api.get<{ data: AutoRepayAttempt[] }>(`/loans/${loanId}/auto-repay/attempts`, { signal })).data,
    staleTime: 0,
    refetchInterval: inProgress ? DURING_ATTEMPT_MS : WHILE_ON_MS,
  });

  // A finished attempt has changed the loan, the wallet and the messages.
  const newest = query.data ? (query.data[0]?.id ?? 0) : undefined;
  const seen = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (seen.current !== undefined && newest !== undefined && newest !== seen.current) {
      for (const queryKey of [['loan', loanId], ['loans'], ['wallet'], ['transactions'], ['notifications']]) {
        void queryClient.invalidateQueries({ queryKey });
      }
    }
    seen.current = newest ?? seen.current;
  }, [newest, loanId, queryClient]);

  return query;
}

export function useNotifications() {
  return useQuery({
    queryKey: ['notifications'],
    queryFn: async ({ signal }) => (await api.get<{ data: AppNotification[] }>('/notifications', { signal })).data,
    refetchInterval: ({ state }) => (state.status === 'error' ? false : WHILE_ON_MS),
  });
}
