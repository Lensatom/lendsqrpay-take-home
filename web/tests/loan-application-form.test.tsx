import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { vi } from 'vitest';
import { LoanApplicationForm } from '@/components/organisms/loan-application-form';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));

describe('LP-108: loan application form', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('cannot be submitted again while an application is being sent', async () => {
    let sent = 0;
    let finish: (response: Response) => void = () => undefined;
    vi.stubGlobal('fetch', () => {
      sent += 1;
      return new Promise<Response>((resolve) => (finish = resolve));
    });
    render(
      <QueryClientProvider client={new QueryClient()}>
        <LoanApplicationForm />
      </QueryClientProvider>,
    );
    fireEvent.change(screen.getByLabelText('How much do you need?'), { target: { value: '60000' } });
    const button = screen.getByRole('button', { name: /apply now/i });
    fireEvent.click(button);
    await waitFor(() => expect(sent).toBe(1));

    expect(button).toBeDisabled();
    fireEvent.click(button);
    finish(new Response(JSON.stringify({ data: { id: 1 } }), { status: 201, headers: { 'Content-Type': 'application/json' } }));
    await waitFor(() => expect(button).toBeEnabled());
    expect(sent).toBe(1);
  });
});
