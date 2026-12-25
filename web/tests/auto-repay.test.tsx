import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { vi } from 'vitest';
import { AttemptTimeline } from '@/components/organisms/attempt-timeline';
import { AutoRepayToggle } from '@/components/organisms/auto-repay-toggle';
import { NotificationsList } from '@/components/organisms/notifications-list';
import type { AutoRepay, AutoRepayAttempt } from '@/lib/types';
import { QueryProvider } from '@/providers/query-provider';

const next = { at: '2030-06-10T07:00:00.000Z', amount: 23_000 };
const off: AutoRepay = { enabled: false, nextAttempt: null, nextAttemptIfEnabled: next, inProgress: null };
const on: AutoRepay = { enabled: true, nextAttempt: next, nextAttemptIfEnabled: next, inProgress: null };
const attempt = (changes: Partial<AutoRepayAttempt> = {}): AutoRepayAttempt => ({
  id: 1,
  scheduledAt: '2030-06-10T07:00:00.000Z',
  amountAttempted: 23_000,
  amountCollected: 10_000,
  result: 'partial',
  reason: 'Your wallet did not have enough money',
  ...changes,
});

let calls: { path: string; method: string; body?: unknown }[];
let reply: (path: string, method: string) => { status: number; body: unknown } | Promise<never>;

beforeEach(() => {
  calls = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    const path = url.replace('/api/backend', '');
    const method = init?.method ?? 'GET';
    calls.push({ path, method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const { status, body } = await reply(path, method);
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const show = (element: React.ReactNode) => render(<QueryProvider>{element}</QueryProvider>);

describe('Auto-repay toggle', () => {
  const toggle = () => screen.getByRole('switch', { name: 'Auto-repay' });
  const changes = () => calls.filter((call) => call.method === 'PUT');

  it('asks for confirmation, showing the next date, time and amount, before turning on', async () => {
    reply = () => ({ status: 200, body: { data: { enabled: true, nextAttempt: next } } });
    show(<AutoRepayToggle loanId={7} autoRepay={off} />);
    expect(toggle()).toHaveAttribute('aria-checked', 'false');
    fireEvent.click(toggle());

    const dialog = screen.getByRole('alertdialog');
    expect(dialog).toHaveTextContent('10 Jun 2030');
    expect(dialog).toHaveTextContent('08:00');
    expect(dialog).toHaveTextContent('₦23,000.00');
    expect(changes()).toHaveLength(0);

    fireEvent.click(within(dialog).getByRole('button', { name: 'Turn on' }));
    await waitFor(() => expect(changes()).toEqual([{ path: '/loans/7/auto-repay', method: 'PUT', body: { enabled: true } }]));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
  });

  it('changes nothing when cancelled', () => {
    show(<AutoRepayToggle loanId={7} autoRepay={off} />);
    fireEvent.click(toggle());
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(calls).toHaveLength(0);
  });

  it('shows the next attempt while on, and confirms turning off', async () => {
    reply = () => ({ status: 200, body: { data: { enabled: false, nextAttempt: null } } });
    show(<AutoRepayToggle loanId={7} autoRepay={on} />);
    expect(toggle()).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByText(/next attempt/i)).toHaveTextContent('₦23,000.00');
    fireEvent.click(toggle());
    fireEvent.click(screen.getByRole('button', { name: 'Turn off' }));
    await waitFor(() => expect(changes()[0]?.body).toEqual({ enabled: false }));
  });

  it('keeps the confirmation open and explains when the change fails', async () => {
    reply = () => ({ status: 500, body: { error: { code: 'INTERNAL_ERROR', message: 'Something went wrong' } } });
    show(<AutoRepayToggle loanId={7} autoRepay={off} />);
    fireEvent.click(toggle());
    fireEvent.click(screen.getByRole('button', { name: 'Turn on' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Something went wrong');
    expect(toggle()).toHaveAttribute('aria-checked', 'false');
  });

  it('cannot be sent twice', async () => {
    let finish: () => void = () => undefined;
    reply = () =>
      new Promise((resolve) => {
        finish = () => (resolve as (value: unknown) => void)({ status: 200, body: { data: on } });
      });
    show(<AutoRepayToggle loanId={7} autoRepay={off} />);
    fireEvent.click(toggle());
    const confirm = screen.getByRole('button', { name: 'Turn on' });
    fireEvent.click(confirm);
    await waitFor(() => expect(confirm).toBeDisabled());
    fireEvent.click(confirm);
    expect(changes()).toHaveLength(1);
    await act(async () => finish());
  });
});

describe('Attempt timeline', () => {
  it('shows a loading state, then every attempt', async () => {
    reply = () => ({
      status: 200,
      body: { data: [attempt({ id: 2, result: 'collected', amountCollected: 23_000, reason: null }), attempt()] },
    });
    show(<AttemptTimeline loanId={7} inProgress={null} />);
    expect(screen.getByLabelText('Loading attempts')).toBeInTheDocument();

    const items = await screen.findAllByRole('listitem');
    expect(items).toHaveLength(2);
    expect(items[0]).toHaveTextContent('Collected');
    expect(items[1]).toHaveTextContent('Part collected');
    expect(items[1]).toHaveTextContent('₦10,000.00');
    expect(items[1]).toHaveTextContent('₦23,000.00');
    expect(items[1]).toHaveTextContent('10 Jun, 08:00');
    expect(items[1]).toHaveTextContent('Your wallet did not have enough money');
  });

  it('shows an empty state', async () => {
    reply = () => ({ status: 200, body: { data: [] } });
    show(<AttemptTimeline loanId={7} inProgress={null} />);
    expect(await screen.findByText('No attempts yet')).toBeInTheDocument();
  });

  it('shows an error state that can be retried', async () => {
    reply = () => ({ status: 404, body: { error: { code: 'NOT_FOUND', message: 'Loan not found' } } });
    show(<AttemptTimeline loanId={7} inProgress={null} />);
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    reply = () => ({ status: 200, body: { data: [attempt()] } });
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findAllByRole('listitem')).toHaveLength(1);
  });

  it('keeps checking while an attempt is in progress', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let list: AutoRepayAttempt[] = [];
    reply = () => ({ status: 200, body: { data: list } });
    show(<AttemptTimeline loanId={7} inProgress={{ scheduledAt: next.at, amount: 23_000 }} />);
    expect(await screen.findByText('In progress')).toBeInTheDocument();
    list = [attempt()];
    await act(async () => vi.advanceTimersByTimeAsync(2_500));

    expect(await screen.findByText('Part collected')).toBeInTheDocument();
    expect(screen.queryByText('In progress')).not.toBeInTheDocument();
  });
});

describe('Notifications', () => {
  it('shows messages', async () => {
    reply = () => ({
      status: 200,
      body: { data: [{ id: 1, title: 'Auto-repay collected ₦23,000.00', message: 'Thank you', loanId: 7, createdAt: next.at }] },
    });
    show(<NotificationsList />);
    expect(await screen.findByText('Auto-repay collected ₦23,000.00')).toBeInTheDocument();
  });

  it('stays hidden when the feature is off', async () => {
    reply = () => ({ status: 404, body: { error: { code: 'ROUTE_NOT_FOUND', message: 'not found' } } });
    const { container } = show(<NotificationsList />);
    await waitFor(() => expect(calls).toHaveLength(1));
    await waitFor(() => expect(container).toBeEmptyDOMElement());
  });
});
