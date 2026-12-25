'use client';

import { useNotifications } from '@/hooks/use-auto-repay';
import { formatDateTime } from '@/lib/format';

const SHOWN = 5;

/** Shows nothing until there is a message, so the page looks the same when the feature is off. */
export function NotificationsList() {
  const { data } = useNotifications();
  if (!data?.length) {
    return null;
  }

  return (
    <section className="rounded-2xl border">
      <h2 className="px-6 pt-5 text-base font-semibold">Notifications</h2>
      <ul className="divide-y px-6 py-2">
        {data.slice(0, SHOWN).map((notification) => (
          <li key={notification.id} className="space-y-1 py-3.5">
            <div className="flex items-baseline justify-between gap-4">
              <p className="text-sm font-medium">{notification.title}</p>
              <p className="shrink-0 text-[13px] text-muted-foreground">{formatDateTime(notification.createdAt)}</p>
            </div>
            <p className="text-[13px] text-muted-foreground">{notification.message}</p>
          </li>
        ))}
      </ul>
    </section>
  );
}
