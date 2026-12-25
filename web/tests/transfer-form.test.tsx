import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { vi } from 'vitest';
import { TransferForm } from '@/components/organisms/transfer-form';

type Reply = () => Promise<Response>;

const json = (status: number, body: unknown) => async () =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const receipt = json(201, {
  data: { reference: 'TRF-1', amount: 1000, fee: 10, totalDebited: 1010, recipient: { accountNumber: '9000000002' }, narration: null, balanceAfter: 0, createdAt: '2025-06-01T10:00:00.000Z' },
});
const offline: Reply = () => Promise.reject(new TypeError('Failed to fetch'));

let keys: string[];
let replies: Reply[];

function setup() {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <TransferForm />
    </QueryClientProvider>,
  );
  fireEvent.change(screen.getByLabelText('Recipient account number'), { target: { value: '9000000002' } });
  setAmount('1000');
}

const setAmount = (value: string) => fireEvent.change(screen.getByLabelText('Amount'), { target: { value } });
const button = () => screen.getByRole('button', { name: /send money/i });
const sent = (count: number) => waitFor(() => expect(keys).toHaveLength(count), { timeout: 4000 });
const idle = () => waitFor(() => expect(button()).toBeEnabled(), { timeout: 4000 });

describe('LP-102: transfer form', () => {
  beforeEach(() => {
    keys = [];
    replies = [];
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (!String(url).endsWith('/wallet/transfers')) {
        return json(200, { data: { id: 1, accountNumber: '9000000001', accountName: 'Ada', balance: 50_000, currency: 'NGN', status: 'active' } })();
      }
      keys.push((init?.headers as Record<string, string>)['Idempotency-Key'] as string);
      return (replies.shift() ?? receipt)();
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('cannot be submitted again while a transfer is being sent', async () => {
    let finish: (response: Response) => void = () => undefined;
    replies = [() => new Promise<Response>((resolve) => (finish = resolve))];
    setup();
    fireEvent.click(button());
    await sent(1);

    expect(button()).toBeDisabled();
    fireEvent.click(button());
    finish(await receipt());
    await idle();
    expect(keys).toHaveLength(1);
  });

  it('uses a new key after the server gives a final refusal', async () => {
    replies = [json(422, { error: { code: 'INSUFFICIENT_FUNDS', message: 'Too low' } })];
    setup();
    fireEvent.click(button());
    await sent(1);
    await idle();
    await new Promise((resolve) => setTimeout(resolve, 50));
    fireEvent.click(button());
    await sent(2);

    expect(keys[1]).not.toBe(keys[0]);
  });

  it('keeps the same key when the network drops and the person tries again', async () => {
    replies = [offline, offline, offline];
    setup();
    fireEvent.click(button());
    await sent(3);
    await idle();
    await new Promise((resolve) => setTimeout(resolve, 50));
    fireEvent.click(button());
    await sent(4);

    expect(new Set(keys).size).toBe(1);
  });

  it('uses a new key when the details change after the network drops', async () => {
    replies = [offline, offline, offline];
    setup();
    fireEvent.click(button());
    await sent(3);
    await idle();
    await new Promise((resolve) => setTimeout(resolve, 50));
    setAmount('2000');
    fireEvent.click(button());
    await sent(4);

    expect(keys[3]).not.toBe(keys[0]);
  });
});
