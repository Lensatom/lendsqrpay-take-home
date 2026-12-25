import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import { LoanOverview } from '@/components/organisms/loan-overview';
import { RepayForm } from '@/components/organisms/repay-form';
import { RepaymentSchedule } from '@/components/organisms/repayment-schedule';
import type { Instalment, LoanDetail } from '@/lib/types';

const late: Instalment = {
  number: 1,
  dueDate: '2030-06-10',
  principal: 20_000,
  interest: 3_000,
  amount: 23_000,
  amountPaid: 6_000,
  status: 'partially_paid',
  paidAt: null,
  overdue: true,
  lateFee: 1_000,
  lateFeePaid: 1_000,
  interestPaid: 3_000,
  principalPaid: 2_000,
  outstanding: 18_000,
};
const loan = (schedule: Instalment[]): LoanDetail => ({
  id: 1,
  reference: 'LN-1',
  principal: 20_000,
  totalRepayable: 23_000,
  amountPaid: 6_000,
  outstanding: 18_000,
  tenureMonths: 1,
  status: 'overdue',
  nextDueDate: '2030-06-10',
  disbursedAt: '2030-05-10T11:00:00.000Z',
  interestRate: 0.05,
  interest: 3_000,
  closedAt: null,
  schedule,
});
const renderForm = (value: LoanDetail) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RepayForm loan={value} />
    </QueryClientProvider>,
  );

describe('Late fees on the loan page', () => {
  it('shows the late fee of each instalment', () => {
    render(<RepaymentSchedule schedule={[late]} />);
    expect(screen.getByRole('columnheader', { name: 'Late fee' })).toBeInTheDocument();
    expect(screen.getByText('₦1,000.00')).toBeInTheDocument();
  });

  it('counts late fees in what the loan costs', () => {
    render(<LoanOverview loan={loan([late])} />);
    expect(screen.getByText('₦24,000.00')).toBeInTheDocument();
    expect(screen.getByText(/includes late fees of/i)).toHaveTextContent('₦1,000.00');
  });

  it('does not mention late fees when there are none', () => {
    render(<LoanOverview loan={loan([{ ...late, lateFee: 0, lateFeePaid: 0 }])} />);
    expect(screen.queryByText(/late fees/i)).not.toBeInTheDocument();
  });

  it('suggests what is left of the instalment, with its fee', () => {
    renderForm(loan([late]));
    expect(screen.getByLabelText<HTMLInputElement>('Amount').value).toBe('18000.00');
  });

  it('works with an answer from the previous API version, whose amount already includes the fee', () => {
    const { outstanding: _outstanding, ...previous } = { ...late, amount: 24_000 };
    renderForm(loan([previous]));
    expect(screen.getByLabelText<HTMLInputElement>('Amount').value).toBe('18000.00');
  });
});
