# Late fees

**The constraint.** The current API reads only `schedule`, `total_repayable` and `amount_paid`, and must stay correct while both versions serve traffic.

## Options

| Option | For | Against |
| --- | --- | --- |
| A. Move the schedule into an instalments table | Easy to query | The current API writes only the JSON, so two copies must be kept in step in both directions |
| B. Keep fees only in a new table | Loans untouched | The current API cannot see fees: it would close loans that still owe them |
| **C. Add fees to the amounts the current API already reads, plus a daily record (chosen)** | Both versions agree on what is owed | `total_repayable` now includes fees |

## How it works

- **Charging.** Each fee adds to the instalment's `amount` and `lateFee` in the JSON and to `total_repayable`, and inserts one row in `late_fee_charges`, all in one transaction holding the loan's lock. A unique key on (loan, instalment, Lagos day) makes a second charge impossible, whichever worker runs. Only the job charges, so both versions always show the same debt; the worker runs it as each Lagos day begins and every 15 minutes.
- **Repaying.** The JSON also stores `lateFeePaid`, `interestPaid` and `principalPaid`. The current API raises only `amountPaid`, so any difference is money it collected. The new version allocates it by the same rule (fees, interest, principal) when it reads the loan, and saves the result before charging or allocating anything else.
- **Reading.** The API returns `amount` and `totalRepayable` without fees, as today, and `outstanding` with them.

## Order of deploys

1. **Expand:** create `late_fee_charges`. Nothing else changes.
2. Deploy the new web, which understands both APIs, then the new API and worker beside the current ones.
3. **Migrate:** the job's first run is the backfill (the new worker starts it; `npm run job -- accrue-late-fees` does the same). It takes one short transaction per loan and can be stopped and run again.
4. Drain the current version.
5. **Contract:** a `_contract_` migration saves the breakdown on every instalment the current version wrote. No column is dropped.

Rolling back the code is safe at any step: the current API keeps collecting fees already charged.

## What we gave up

- Reports that read `total_repayable` as principal plus interest must subtract fees.
- During the rollout, the current API shows fees inside the instalment amount, without a separate line.
- A repayment made before that day's charge has run lowers the principal it is charged on, in the borrower's favour.
- Instalments remain in JSON, which is harder to query than a table.

## Auditing a fee

Every charge is one row in `late_fee_charges`: loan, instalment, Lagos day, unpaid principal that day, rate, limit, amount and rule version. Finance can recompute any row from its own values: unpaid principal × rate, rounded half up, or whatever is left under the limit if that is less. An instalment's rows add up to its `lateFee`. Rows are never changed or deleted. A row whose `created_at` is later than its day was charged in arrears, on the unpaid principal at that moment; that is how the backfill shows.
