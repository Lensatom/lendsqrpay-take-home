'use client';

import { CalendarClock } from 'lucide-react';
import { Badge } from '@/components/atoms/badge';
import { Money } from '@/components/atoms/money';
import { Skeleton } from '@/components/atoms/skeleton';
import { EmptyState } from '@/components/molecules/empty-state';
import { ErrorState } from '@/components/molecules/error-state';
import { useAutoRepayAttempts } from '@/hooks/use-auto-repay';
import { formatDateTime } from '@/lib/format';
import type { AttemptInProgress, AutoRepayAttempt } from '@/lib/types';

const results = {
  collected: { label: 'Collected', variant: 'success' },
  partial: { label: 'Part collected', variant: 'warning' },
  nothing_collected: { label: 'Nothing collected', variant: 'secondary' },
  failed: { label: 'Failed', variant: 'destructive' },
} as const satisfies Record<AutoRepayAttempt['result'], unknown>;

export function AttemptTimeline({ loanId, inProgress }: { loanId: number; inProgress: AttemptInProgress | null }) {
  const { data, isPending, isError, refetch } = useAutoRepayAttempts(loanId, inProgress);
  // The loan may be a moment behind the list, so do not show an attempt as both in progress and finished.
  const running = inProgress && !data?.some((attempt) => attempt.scheduledAt === inProgress.scheduledAt) ? inProgress : null;

  return (
    <section className="rounded-2xl border">
      <h2 className="px-6 pt-5 text-base font-semibold">Auto-repay attempts</h2>
      {isPending ? (
        <div aria-label="Loading attempts" aria-busy className="space-y-3 p-6">
          <Skeleton className="h-12 w-full" />
          <Skeleton className="h-12 w-full" />
        </div>
      ) : isError ? (
        <ErrorState message="We could not load your Auto-repay attempts." onRetry={() => refetch()} />
      ) : data.length === 0 && !running ? (
        <EmptyState icon={CalendarClock} title="No attempts yet" description="Each Auto-repay attempt will show up here." />
      ) : (
        <ol className="divide-y px-6 py-2">
          {running ? (
            <li className="flex items-center justify-between gap-4 py-3.5" aria-live="polite">
              <div className="space-y-1">
                <p className="text-sm font-medium">{formatDateTime(running.scheduledAt)}</p>
                <p className="text-[13px] text-muted-foreground">
                  Collecting <Money amount={running.amount} />
                </p>
              </div>
              <Badge variant="brand">In progress</Badge>
            </li>
          ) : null}
          {data.map((attempt) => (
            <li key={attempt.id} className="flex items-start justify-between gap-4 py-3.5">
              <div className="space-y-1">
                <p className="text-sm font-medium">{formatDateTime(attempt.scheduledAt)}</p>
                <p className="text-[13px] text-muted-foreground">
                  <Money amount={attempt.amountCollected} /> of <Money amount={attempt.amountAttempted} />
                </p>
                {attempt.reason ? <p className="text-[13px] text-muted-foreground">{attempt.reason}</p> : null}
              </div>
              <Badge variant={results[attempt.result].variant}>{results[attempt.result].label}</Badge>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
