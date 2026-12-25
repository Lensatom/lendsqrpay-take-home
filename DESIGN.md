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

# Auto-repay

**The constraint.** Two workers, manual repayments and salary credits can reach the same loan at the same moment, and any of them can crash at any point.

## Options

| Option | For | Against |
| --- | --- | --- |
| A. A Redis lock around each collection | Little code | A lock can expire while its worker is still charging, so it cannot prove a single charge |
| B. A job queue such as BullMQ | Retries built in | Delivers at least once, so the database must still prevent a second charge |
| **C. Attempts as rows in MySQL (chosen)** | The attempt and the money commit together | Workers poll the database |

## How collection happens exactly once

1. **Start.** At each slot, a worker records one attempt for each loan with Auto-repay on and something due, and commits. A unique key on (loan, slot) lets only one worker create it.
2. **Collect.** One transaction locks the wallet, the loan and the attempt, in that order. It continues only if the attempt is still unfinished. It works out again what is due, takes that or the wallet balance, whichever is less, and writes the ledger entry, the repayment, the loan, the attempt's result and the notification together.
3. **Recover.** A crash in step 2 rolls everything back and leaves the attempt unfinished, so any worker can repeat it once its 15-second lease ends. The lease only saves wasted work. If two workers try anyway, the second waits for the lock, finds the attempt finished and stops.

After five interrupted tries, the attempt is recorded as `failed` and the next slot carries on.

Manual repayments and salary credits take the same locks, so whichever comes second sees what the first one paid.

## Rules

- **Slots** (Lagos time): 08:00, 14:00 and 20:00 on a due date, then 08:00 each day until it is cleared. A worker that was down runs only the latest missed slot.
- **Amount:** every instalment due by the day of the slot, with late fees, oldest first. An attempt delayed past midnight keeps its own day, so it never takes an instalment that became due since.
- **Turning it off** stops every attempt that has not been recorded in step 1. A recorded one finishes.
- **Rollout:** new tables only, so the previous version is unaffected. With `AUTO_REPAY_ENABLED` unset, the endpoints answer 404 and workers collect nothing.

## Measured

`npm run measure:auto-repay` gives 20,000 loans an instalment due at 08:00 and starts two worker processes. A third of the way through it kills one with `SIGKILL` while it holds unfinished attempts, and starts a replacement.

| | Result |
| --- | --- |
| Time for 20,000 attempts | **23.5 s** (849 a second); the limit is 15 minutes |
| Attempts the killed worker left unfinished | 9, all finished by another worker |
| Loans charged twice or missed | 0 |
| Wallets that differ from the ledger | 0 |

This was on an M1 Pro laptop, with MySQL and both workers in Docker (10 CPUs, 8 GB). A hosted database with slower storage will take longer.

## Before rolling out to all 40,000 borrowers

I would send a reminder the day before each collection. An attempt can empty a wallet, and a borrower who expects it can add money or turn it off first.
