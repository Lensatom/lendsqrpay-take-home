import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Suspense } from 'react';
import { vi } from 'vitest';
import LoanDetailPage from '@/app/(dashboard)/loans/[id]/page';
import LoansPage from '@/app/(dashboard)/loans/page';
import { TransactionsList } from '@/components/organisms/transactions-list';
import { WalletSummary } from '@/components/organisms/wallet-summary';
import type { Instalment } from '@/lib/types';
import { QueryProvider } from '@/providers/query-provider';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }));

type Path = '/' | '/loans' | `/loans/${number}`;

const params: Record<string, Promise<{ id: string }>> = {
  '1': Promise.resolve({ id: '1' }),
  '2': Promise.resolve({ id: '2' }),
};

/** The dashboard, with the real pages and the real cache settings. */
function Dashboard({ path }: { path: Path }) {
  const id = path.split('/')[2];
  return (
    <QueryProvider>
      <Suspense>
        {path === '/' ? (
          <>
            <WalletSummary />
            <TransactionsList />
          </>
        ) : id ? (
          <LoanDetailPage params={params[id] as Promise<{ id: string }>} />
        ) : (
          <LoansPage />
        )}
      </Suspense>
    </QueryProvider>
  );
}

const instalment = (number: number, amount: number): Instalment => ({
  number,
  dueDate: `2030-0${number}-10`,
  principal: amount - 1_000,
  interest: 1_000,
  amount,
  amountPaid: 0,
  status: 'pending',
  paidAt: null,
  overdue: false,
});

/** A small stand-in for the API that remembers balances and repayments. */
function fakeServer() {
  const loans: Record<string, { principal: number; paid: number; schedule: Instalment[] }> = {
    '1': { principal: 60_000, paid: 0, schedule: [1, 2, 3].map((n) => instalment(n, 23_000)) },
    '2': { principal: 20_000, paid: 0, schedule: [1, 2].map((n) => instalment(n, 11_000)) },
  };
  const state = { balance: 80_000, transactions: [] as object[], repaidLoans: [] as string[], keys: [] as (string | undefined)[] };
  const holds: { path: string; until: Promise<void> }[] = [];
  const answers = new Map<string, string>();
  let lostAnswers = 0;

  const detail = (id: string) => {
    const loan = loans[id] as (typeof loans)[string];
    const total = loan.schedule.reduce((sum, item) => sum + item.amount, 0);
    return {
      id: Number(id),
      reference: `LN-${id}`,
      principal: loan.principal,
      totalRepayable: total,
      amountPaid: loan.paid,
      outstanding: total - loan.paid,
      tenureMonths: loan.schedule.length,
      status: loan.paid >= total ? 'closed' : 'active',
      nextDueDate: '2030-01-10',
      disbursedAt: '2029-12-10T10:00:00.000Z',
      interestRate: 0.05,
      interest: total - loan.principal,
      closedAt: null,
      schedule: loan.schedule,
    };
  };

  const answer = (path: string, init?: RequestInit): object => {
    if (path === '/wallet') {
      return { id: 1, accountNumber: '9000000001', accountName: 'Ada Obi', balance: state.balance, currency: 'NGN', status: 'active' };
    }
    if (path === '/loans') {
      return Object.keys(loans).map(detail);
    }
    const id = path.split('/')[2] as string;
    if (init?.method !== 'POST') {
      return detail(id);
    }
    const { amount } = JSON.parse(String(init.body)) as { amount: number };
    const loan = loans[id] as (typeof loans)[string];
    let left = amount;
    loan.schedule = loan.schedule.map((item) => {
      const applied = Math.min(left, item.amount - item.amountPaid);
      left -= applied;
      const amountPaid = item.amountPaid + applied;
      return { ...item, amountPaid, status: amountPaid === item.amount ? 'paid' : amountPaid > 0 ? 'partially_paid' : 'pending' };
    });
    loan.paid += amount;
    state.balance -= amount;
    state.repaidLoans.push(id);
    state.transactions.unshift({
      id: state.transactions.length + 1,
      direction: 'debit',
      amount,
      category: 'loan_repayment',
      reference: `RPY-${state.transactions.length + 1}`,
      narration: `Repayment for loan LN-${id}`,
      counterparty: null,
      createdAt: '2030-01-05T10:00:00.000Z',
    });
    return { reference: 'RPY', amount, loan: detail(id) };
  };

  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    const path = url.replace('/api/backend', '');
    const isRepayment = init?.method === 'POST';
    const key = (init?.headers as Record<string, string> | undefined)?.['Idempotency-Key'];
    const stored = key && answers.get(key);
    if (isRepayment) {
      state.keys.push(key);
    }
    const body = stored
      ? null
      : path.startsWith('/wallet/transactions')
        ? { data: [...state.transactions], meta: { page: 1, limit: 10, total: state.transactions.length, pages: 1 } }
        : { data: answer(path, init) };
    const text = stored || JSON.stringify(body);
    if (key) {
      answers.set(key, text);
    }
    await holds.find((hold) => hold.path === path)?.until;
    if (isRepayment && lostAnswers > 0) {
      lostAnswers -= 1;
      throw new TypeError('Failed to fetch');
    }
    return new Response(text, { status: isRepayment ? 201 : 200, headers: { 'Content-Type': 'application/json' } });
  });

  return {
    state,
    hold(path: string) {
      let release: () => void = () => undefined;
      holds.push({ path, until: new Promise((resolve) => (release = resolve)) });
      return () => act(async () => release());
    },
    loseAnswers: (count: number) => (lostAnswers = count),
  };
}

describe('LP-107: the dashboard shows current information', () => {
  let server: ReturnType<typeof fakeServer>;
  let view: ReturnType<typeof render>;

  const open = async (path: Path) => {
    await act(async () => {
      if (view) {
        view.rerender(<Dashboard path={path} />);
      } else {
        view = render(<Dashboard path={path} />);
      }
    });
  };
  const amountField = () => screen.getByLabelText<HTMLInputElement>('Amount');
  const repay = (amount: string) => {
    fireEvent.change(amountField(), { target: { value: amount } });
    fireEvent.click(screen.getByRole('button', { name: /^repay/i }));
  };
  const title = (text: string) => screen.findByRole('heading', { name: text });

  beforeEach(() => {
    server = fakeServer();
    view = undefined as unknown as ReturnType<typeof render>;
  });
  afterEach(() => vi.unstubAllGlobals());

  it('shows the loan that was opened', async () => {
    await open('/loans/1');
    expect(await title('₦60,000.00 loan')).toBeInTheDocument();
    expect(amountField().value).toBe('23000.00');
  });

  it('shows the new wallet balance and transaction after a repayment', async () => {
    await open('/');
    expect(await screen.findByText('₦80,000.00')).toBeInTheDocument();
    await open('/loans/1');
    await title('₦60,000.00 loan');
    repay('5000');
    await waitFor(() => expect(server.state.balance).toBe(75_000));
    await open('/');

    expect(await screen.findByText('₦75,000.00')).toBeInTheDocument();
    expect(screen.queryByText('₦80,000.00')).not.toBeInTheDocument();
    expect(await screen.findByText('Repayment for loan LN-1')).toBeInTheDocument();
  });

  it('shows the new outstanding amount in the list of loans', async () => {
    await open('/loans');
    expect(await screen.findByText('₦69,000.00')).toBeInTheDocument();
    await open('/loans/1');
    await title('₦60,000.00 loan');
    repay('5000');
    await waitFor(() => expect(server.state.balance).toBe(75_000));
    await open('/loans');

    expect(await screen.findByText('₦64,000.00')).toBeInTheDocument();
  });

  it('updates the loan page itself and suggests what is left of the instalment', async () => {
    await open('/loans/1');
    await title('₦60,000.00 loan');
    repay('5000');

    expect(await screen.findByText('₦64,000.00')).toBeInTheDocument();
    await waitFor(() => expect(amountField().value).toBe('18000.00'));
  });

  it('refreshes when the answer to a repayment is lost, because the money may have moved', async () => {
    await open('/loans/1');
    await title('₦60,000.00 loan');
    server.loseAnswers(10);
    repay('5000');

    expect(await screen.findByText('₦64,000.00', undefined, { timeout: 4000 })).toBeInTheDocument();
  });

  it('tries again after a lost answer without paying twice', async () => {
    await open('/loans/1');
    await title('₦60,000.00 loan');
    server.loseAnswers(1);
    repay('5000');

    await waitFor(() => expect(server.state.keys).toHaveLength(2), { timeout: 4000 });
    expect(server.state.keys[0]).toEqual(expect.any(String));
    expect(server.state.keys[1]).toBe(server.state.keys[0]);
    expect(await screen.findByText('₦64,000.00')).toBeInTheDocument();
    expect(server.state.balance).toBe(75_000);
  });

  it('treats a second repayment of the same amount as a new one', async () => {
    await open('/loans/1');
    await title('₦60,000.00 loan');
    repay('5000');
    expect(await screen.findByText('₦64,000.00')).toBeInTheDocument();
    repay('5000');

    expect(await screen.findByText('₦59,000.00')).toBeInTheDocument();
    expect(server.state.balance).toBe(70_000);
  });

  it('does not show the previous loan while the next one loads', async () => {
    await open('/loans/1');
    await title('₦60,000.00 loan');
    const release = server.hold('/loans/2');
    await open('/loans/2');

    expect(screen.queryByText('₦60,000.00 loan')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^repay/i })).not.toBeInTheDocument();
    await release();
    expect(await title('₦20,000.00 loan')).toBeInTheDocument();
  });

  it('repays the loan that was opened when another was still loading', async () => {
    const release = server.hold('/loans/1');
    await open('/loans/1');
    await open('/loans/2');
    await release();
    await waitFor(() => expect(screen.getByRole('button', { name: /^repay/i })).toBeInTheDocument());
    repay('1000');

    await waitFor(() => expect(server.state.repaidLoans).toHaveLength(1));
    expect(server.state.repaidLoans).toEqual(['2']);
  });
});
