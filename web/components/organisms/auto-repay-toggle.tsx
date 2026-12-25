'use client';

import { useId, useState } from 'react';
import { Button } from '@/components/atoms/button';
import { Money } from '@/components/atoms/money';
import { Spinner } from '@/components/atoms/spinner';
import { useSetAutoRepay } from '@/hooks/use-auto-repay';
import { formatDate, formatTime } from '@/lib/format';
import type { AutoRepay, NextAttempt } from '@/lib/types';
import { cn } from '@/lib/utils';

function AttemptSummary({ attempt }: { attempt: NextAttempt }) {
  return (
    <>
      <Money amount={attempt.amount} /> on {formatDate(attempt.at)} at {formatTime(attempt.at)}
    </>
  );
}

export function AutoRepayToggle({ loanId, autoRepay }: { loanId: number; autoRepay: AutoRepay }) {
  const [confirming, setConfirming] = useState(false);
  const change = useSetAutoRepay(loanId);
  const labelId = useId();
  const { enabled, nextAttempt, nextAttemptIfEnabled, inProgress } = autoRepay;

  const close = () => {
    setConfirming(false);
    change.reset();
  };

  return (
    <section className="grid gap-4 rounded-2xl border p-6">
      <div className="flex items-start justify-between gap-4">
        <div className="space-y-1">
          <h2 id={labelId} className="text-base font-semibold">
            Auto-repay
          </h2>
          <p className="text-sm text-muted-foreground">We collect each payment from your wallet when it is due.</p>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={enabled}
          aria-labelledby={labelId}
          disabled={confirming}
          onClick={() => setConfirming(true)}
          className={cn(
            'inline-flex h-6 w-11 shrink-0 items-center rounded-full p-0.5 transition-colors outline-none focus-visible:ring-[3px] focus-visible:ring-ring/40 disabled:opacity-60',
            enabled ? 'bg-brand' : 'bg-input',
          )}
        >
          <span className={cn('size-5 rounded-full bg-background shadow-sm transition-transform', enabled && 'translate-x-5')} />
        </button>
      </div>

      {enabled && nextAttempt && !confirming ? (
        <p className="text-sm">
          Next attempt: <AttemptSummary attempt={nextAttempt} />
        </p>
      ) : null}

      {confirming ? (
        <div role="alertdialog" aria-labelledby={labelId} className="grid gap-4 rounded-xl bg-muted p-4 text-sm">
          {enabled ? (
            <p>
              Turn off Auto-repay?{' '}
              {nextAttempt ? (
                <>
                  We will not collect <AttemptSummary attempt={nextAttempt} />.
                </>
              ) : null}{' '}
              {inProgress ? 'The attempt already in progress will finish.' : null}
            </p>
          ) : (
            <p>
              {nextAttemptIfEnabled ? (
                <>
                  The next attempt is <AttemptSummary attempt={nextAttemptIfEnabled} />.{' '}
                </>
              ) : null}
              If your wallet has less, we take what is there and try again.
            </p>
          )}
          {change.isError ? (
            <p role="alert" className="text-destructive">
              {change.error.message}
            </p>
          ) : null}
          <div className="flex gap-2">
            <Button
              type="button"
              size="sm"
              variant={enabled ? 'destructive' : 'brand'}
              disabled={change.isPending}
              onClick={() => change.mutate(!enabled, { onSuccess: close })}
            >
              {change.isPending ? <Spinner /> : null}
              {enabled ? 'Turn off' : 'Turn on'}
            </Button>
            <Button type="button" size="sm" variant="outline" disabled={change.isPending} onClick={close}>
              Cancel
            </Button>
          </div>
        </div>
      ) : null}
    </section>
  );
}
