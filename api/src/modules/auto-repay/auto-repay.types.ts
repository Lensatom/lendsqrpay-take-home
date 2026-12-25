export type AttemptResult = 'collected' | 'partial' | 'nothing_collected' | 'failed';

export interface SettingsRow {
  loan_id: number;
  enabled: number;
  next_attempt_at: Date | null;
}

export interface AttemptRow {
  id: number;
  loan_id: number;
  scheduled_at: Date;
  amount_attempted: number;
  amount_collected: number;
  /** Null until the attempt is finished. */
  result: AttemptResult | null;
  reason: string | null;
  tries: number;
}
