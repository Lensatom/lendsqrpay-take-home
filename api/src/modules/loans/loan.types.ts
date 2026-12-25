export type InstalmentStatus = 'pending' | 'partially_paid' | 'paid';

export interface Instalment {
  number: number;
  dueDate: string;
  principal: number;
  interest: number;
  /** Includes the late fees charged so far, because the previous API version reads what is owed from here. */
  amount: number;
  amountPaid: number;
  status: InstalmentStatus;
  paidAt: string | null;
  // Missing until the first charge or repayment. Read them through withBreakdown().
  lateFee?: number;
  lateFeePaid?: number;
  interestPaid?: number;
  principalPaid?: number;
  /** The last Lagos day that was charged. */
  lateFeeThrough?: string;
}

export type LoanStatus = 'active' | 'overdue' | 'closed';

export interface LoanRow {
  id: number;
  reference: string;
  user_id: number;
  wallet_id: number;
  principal: number;
  interest_rate: number;
  interest: number;
  /** Principal, interest and the late fees charged so far. */
  total_repayable: number;
  amount_paid: number;
  tenure_months: number;
  status: LoanStatus;
  schedule: Instalment[] | string;
  next_due_date: string | Date | null;
  disbursed_at: Date;
  closed_at: Date | null;
  created_at: Date;
  updated_at: Date;
}
