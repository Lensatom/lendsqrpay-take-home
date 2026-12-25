# Fixes

## LP-106: transaction history accessible across accounts

**Root cause.** `GET /wallet/transactions` used the `walletId` query parameter without checking that it belonged to the caller, and put `sort` directly into `ORDER BY` (SQL injection). Separately, `JWT_SECRET` silently fell back to `secret`, so anyone could sign a token for any account.

**Fix.** Another user's `walletId` gets a 404, as other users' loans already do. `sort` accepts only `asc` or `desc`, and the query uses Knex's `orderBy` instead of raw SQL. The API refuses to start with a missing or default secret unless `NODE_ENV` is explicitly `development` or `test`. The dashboard no longer sends `walletId`.

**Why not the obvious alternative.** Simply ignoring `walletId` would return the caller's own history for a request about someone else's, hiding misuse, and would leave the injection and the forgeable tokens in place. Checking only for `NODE_ENV=production` would miss deployments that forget to set it, because it defaults to `development`. The check runs where tokens are signed, so migrations, jobs and the worker still run without the secret.

**Behaviour to know about.** A `sort` value other than `asc` or `desc` now gets a 422. Mobile v3 sends only `page` and `limit`, so it is unaffected. Set `JWT_SECRET` before deploying this version.

**Data in production.** No data is corrupted; this was exposure, not modification. To assess it, search the request logs for `/wallet/transactions` calls where `walletId` is not the caller's wallet or `sort` is not `asc` or `desc`. If the secret was ever missing or weak, rotate it, which signs everyone out. Forged tokens look valid in the logs, so also look for activity with no matching login.

**Tests.** `api/tests/integration/wallet-access.test.ts` and `api/tests/unit/config.test.ts`.

## LP-101: wallet balances higher than the ledger

**Root cause.** `createTransfer` credited the receiver on a separate database connection, outside the transfer's transaction. When a later step failed, everything rolled back except that credit. Notes of 141 to 200 characters triggered it every time, because the API accepts 200 but the columns held 140. Separately, the balance was reduced by the unrounded fee while the ledger stored the rounded one, and `roundMoney` rounded some half-kobo values down, so some transfers drifted by one kobo.

**Fix.** The credit uses the transfer's transaction. The helpers that write money no longer have a default connection, so leaving out the transaction is now a compile error. The fee is rounded once, half up, before anything uses it. `narration` is widened to 200 in `ledger_entries` and `transfers`.

**Why not the obvious alternative.** Changing only the note length would hide the easiest trigger and leave every other mid-transfer failure (deadlock, lost connection) creating money. We widened the columns rather than cutting the API to 140 because 200 is the limit in the business logic. The change is metadata-only, does not block writes and is safe while the previous version is serving traffic. Run it before deploying the new code.

**Finding every affected wallet.** Start from `wallets`: seven of the nine affected wallets in the seed have no ledger rows, so an inner join would miss them. On the full ledger, run it on a replica.

```sql
SELECT w.id AS wallet_id,
       w.balance,
       COALESCE(l.total, 0) AS ledger_total,
       w.balance - COALESCE(l.total, 0) AS off_by
FROM wallets w
LEFT JOIN (
  SELECT wallet_id, SUM(CASE direction WHEN 'credit' THEN amount ELSE -amount END) AS total
  FROM ledger_entries
  GROUP BY wallet_id
) l ON l.wallet_id = w.id
WHERE w.balance <> COALESCE(l.total, 0)
ORDER BY w.id;
```

On the seed this returns 9 wallets totalling NGN 18,450.00.

**Data in production.** Not repaired by this change. The ledger is the record of truth and these transfers never completed, so the repair is to lower each balance by `off_by`, one locked wallet at a time, recalculating the difference under the lock. If the customer has already spent the money, the balance would go below zero, which the database forbids; finance should then approve a write-off entry in the ledger instead. Run it after the old version is drained, since the old code can still create new differences.

**Tests.** `api/tests/integration/transfer-ledger.test.ts` and `api/tests/unit/money.test.ts`.

## LP-102: one transfer charged twice

**Root cause.** The route looked up the `Idempotency-Key`, moved the money and only then saved the key, so a second request arriving in between found nothing and paid again. The index on the key was not unique, and the web form could be submitted again while a transfer was in flight.

**Fix.** The key is reserved under a unique index before any money moves, and the final response is saved in the same transaction as the transfer. A repeat gets a 409 while the first request is running, then the stored response, including 4xx. A 5xx releases the key. If the process dies, a retry can take over the reservation after 60 seconds, and the first attempt can then no longer commit. Keys expire after 24 hours. The web form disables its button while sending, keeps its key after a network failure, and uses a new key after a final refusal or a change of details.

**Why not the obvious alternative.** Disabling the button does not help mobile users or network retries. A unique index on the existing columns would fail in production, which already holds repeated keys. The unique index is therefore on a new nullable column, `claim_key`, which old rows and the previous API version leave empty.

**Deploying.** Run the migration before the new code. While both versions serve traffic, simultaneous requests can still pay twice if the old version handles one of them, because it does not reserve keys. This ends when the old version is drained.

**Finding the double payments.** Every row returned is an extra transfer; the first one for each key is legitimate. A key reused more than 24 hours later is a new request under the contract, so check `seconds_after_first` before treating a row as a duplicate.

```sql
SELECT * FROM (
  SELECT k.user_id, k.idempotency_key, t.reference, t.sender_wallet_id, t.receiver_wallet_id, t.amount, t.fee,
         ROW_NUMBER() OVER w AS attempt,
         TIMESTAMPDIFF(SECOND, FIRST_VALUE(t.created_at) OVER w, t.created_at) AS seconds_after_first
  FROM idempotency_keys k
  JOIN transfers t ON t.reference = JSON_UNQUOTE(JSON_EXTRACT(k.response_body, '$.data.reference'))
  WHERE k.response_status = 201
  WINDOW w AS (PARTITION BY k.user_id, k.idempotency_key, k.request_hash ORDER BY t.id)
) payments
WHERE attempt > 1
ORDER BY user_id;
```

On the seed this returns 12 extra transfers: NGN 1,125,000.00 plus NGN 1,200.00 in fees.

**Data in production.** Not repaired by this change. For each extra transfer, add reversing ledger entries and adjust both balances in one transaction: return the amount and fee to the sender and take the amount back from the receiver. Never delete the original rows. If the receiver has spent the money, finance decides who bears the loss.

**Tests.** `api/tests/integration/transfer-idempotency.test.ts`, `api/tests/integration/idempotency-claims.test.ts` and `web/tests/transfer-form.test.tsx`.

## LP-110: repayments failing with a 500 around 08:00

**Root cause.** A repayment locked the loan and then the wallet, while a salary credit for an overdue borrower locked the wallet and then the loan. When they met, MySQL reported a deadlock and cancelled one, usually the repayment, and the API returned a 500. Two related deadlocks had the same effect: simultaneous credits to one wallet (the `funding_events` foreign key takes a shared lock before the balance update needs an exclusive one), and two people transferring to each other.

**Fix.** Every one of these transactions now locks wallets first, by ascending id, and then the loan. Repayments read the loan after taking the locks, so the amount owed is current. As a safety net, `withTransaction` runs a deadlocked transaction again, up to 5 attempts. MySQL rolls the cancelled attempt back completely, so nothing is charged twice.

**Why not the obvious alternative.** Retrying alone would hide the errors but leave the deadlocks happening at the busiest time of day, when retries are most likely to collide again. The lock order removes the cause.

**Deploying.** No migration. The previous version keeps its old lock order, so its repayments can still fail until it is drained.

**Data in production.** None corrupted: a deadlocked transaction leaves nothing behind, and in the seed every loan's `amount_paid` equals the sum of its repayments. The provider retries failed webhooks for 24 hours. As a check, compare the provider's settlement report with `funding_events` for credits that never succeeded.

**Tests.** `api/tests/integration/repayment-deadlock.test.ts`.

## LP-108: a borrower with two active loans

**Root cause.** `applyForLoan` checked for an open loan before it locked the wallet. Applications that arrived together all passed the check, then took turns at the wallet and were each paid out. The web form also allowed a second submit while the first was in flight.

**Fix.** The wallet is locked first and the check runs after it. A borrower has exactly one wallet (`wallets.user_id` is unique), so their applications take turns across all API instances, and the second one gets `409 ACTIVE_LOAN_EXISTS`. The form disables its button while sending.

**Why not the obvious alternative.** A unique index allowing one open loan per borrower cannot be created on today's data, because some borrowers already have two. It is worth adding in a later migration as a second line of defence, once those loans are settled.

**Deploying.** No migration. The previous version still checks before locking, so a second loan remains possible until it is drained.

**Finding affected borrowers.**

```sql
SELECT user_id, COUNT(*) AS open_loans, GROUP_CONCAT(id ORDER BY id) AS loan_ids,
       SUM(principal) - MIN(principal) AS extra_principal
FROM loans
WHERE status IN ('active', 'overdue')
GROUP BY user_id
HAVING COUNT(*) > 1
ORDER BY user_id;
```

On the seed this returns 4 borrowers (4127, 9154, 16630, 29871). Each has two loans for the same amount created within 0.3 seconds, NGN 500,000.00 of extra principal in total.

**Data in production.** Not repaired by this change; risk should approve each case. If the extra principal is still in the wallet and nothing has been repaid on the second loan, debit it with a reversing ledger entry and close that loan without charging interest, in one transaction. If it has been spent, agree a repayment plan with the borrower and keep the loan open. Never delete a loan row.

**Tests.** `api/tests/integration/single-open-loan.test.ts` and `web/tests/loan-application-form.test.tsx`.

## LP-109: signup hanging and memory climbing when Karma is slow

**Root cause.** Calls to Karma had no time limit, so each signup waited as long as Karma did and stayed in memory. Every result was also kept in a map that never emptied, which leaked memory and let loans be approved on results older than the one hour the README allows.

**Fix.** Each call has a hard 3 second limit and is cancelled when it is reached. Email and phone are checked in parallel, so signup stays inside its 5 seconds. Results are no longer kept. If Karma does not give a clear answer, signup and loan applications return `503 KARMA_UNAVAILABLE`. Loan applications check for an open loan first, so repeated attempts do not reach Karma.

Three related faults in the same code are fixed too: a 200 response that was not a Karma answer (for example a maintenance page) counted as "not blacklisted"; loans checked only the email and not the phone number; and failed lookups logged the Adjutor API key.

**Why not the obvious alternative.** Axios's `timeout` option alone can be kept alive by a response that trickles in, so an abort signal limits the whole call. A one hour cache would meet the README's rule, but would still lend to someone blacklisted within that hour, and it saves few calls because people sign up once and borrow rarely.

**To confirm with the business.** When Karma is down, new signups are asked to try again later. Letting them in and checking afterwards is possible, but would admit blacklisted people.

**Data in production.** Karma results were never stored, so the database cannot show who was approved on an old or broken one. Check every borrower with an open loan against Karma again, by email and phone. Replace the Adjutor API key, because it may be in the logs, and restrict or purge those logs.

**Tests.** `api/tests/integration/karma-outage.test.ts`.

## LP-104: loans marked overdue on their due date

**Root cause.** The code compared the current time with midnight UTC at the start of the due date, so an instalment became late at 01:00 Lagos time on the day it was due. The overdue job also read the database's `NOW()` instead of the application clock.

**Fix.** `businessDate()` gives the Lagos calendar day from the application clock, and an instalment is late only when that day is after its due date. The overdue job, the loan view, collection from salaries and the status after a repayment all use this one rule. Before, a salary could pay an instalment that was only due that day, and a loan whose only remaining instalment was due today stayed overdue. New due dates are counted from the Lagos day of disbursement; loans paid out between 00:00 and 01:00 were dated a day early.

**Why not the obvious alternative.** Correcting only the time zone would mark people late even earlier, at 00:00 on the due date. Adding a day in UTC would be an hour late. Comparing calendar days needs no hour arithmetic.

**Deploying.** No migration. The previous API and worker keep the old rule until they are drained.

**Data in production.** None of the cases below exist in the seed.

1. Loans marked overdue on their due date. They become correct the next day if still unpaid. Once the previous worker is drained, run this once (the database session is in UTC, and Lagos is UTC+1 all year):

```sql
UPDATE loans
SET status = 'active'
WHERE status = 'overdue'
  AND next_due_date >= DATE(UTC_TIMESTAMP() + INTERVAL 1 HOUR);
```

2. Open loans whose due dates are a day early because they were paid out between 00:00 and 01:00 Lagos time. Move only their unpaid instalments to the right day, after telling the borrower:

```sql
SELECT id, user_id, disbursed_at, next_due_date
FROM loans
WHERE status <> 'closed'
  AND TIME(disbursed_at) >= '23:00:00';
```

3. Instalments collected from a salary on their due date. The borrower owed the money, so nothing is returned.

**Tests.** `api/tests/integration/lagos-due-dates.test.ts`.

## LP-103: instalments that do not add up to the total repayable

**Root cause.** `buildRepaymentSchedule` rounded one instalment and repeated it, so the schedule could be up to 2 kobo off the total. A borrower who paid every instalment as shown was left with a kobo owed on a loan that never closed and blocked a new one, or had the last payment refused as an overpayment.

**Fix.** Every instalment but the last is still rounded half up; the last takes the remainder. The principal and interest inside each instalment are split the same way and add up too, which late fees will depend on.

**Why not the obvious alternative.** Closing a loan when only a kobo is left would hide the symptom, and the schedule would still not match the total. The last instalment takes the difference, not the first, so borrowers who are already repaying keep the payments they were promised.

**Data in production.** Schedules already stored are wrong too: 1,161 open and 327 closed loans in the seed. `20261225130000_contract_correct_last_instalments` corrects the last unpaid instalment of each open loan. No money moves and `total_repayable` does not change. It is a contract migration because the previous API version keeps creating wrong schedules until it is drained. It locks one loan at a time, can be run again safely, and skips any loan that is off by more than rounding can explain. Closed loans owe nothing and are left as they are.

Loans whose instalments are all paid but which still owe a kobo are not touched. The seed has none. Find them with the query below; I would have finance write off the difference and close them.

```sql
SELECT id, user_id, total_repayable - amount_paid AS still_owed
FROM loans
WHERE status <> 'closed'
  AND next_due_date IS NULL
  AND amount_paid < total_repayable;
```

**Tests.** `api/tests/integration/schedule-totals.test.ts`.

## LP-105: slow transaction history

**Root cause.** `ledger_entries` had no index on `wallet_id`, so every request scanned the whole ledger twice, once for the page and once for the count. The other party's name was then looked up with one query per transaction, up to 100 per page.

**Fix.** An index on `(wallet_id, created_at)` finds a wallet's entries already in order, and all names on a page come from one query. The request and response used by mobile version 3 are unchanged.

**Why not the obvious alternative.** Caching would show stale history after a transfer and leave the first load slow. A longer timeout would only hide the load on the database. Cursor paging would be faster still on very deep pages, but mobile version 3 needs `page`, `total` and `pages`.

**Measured** on a temporary table of 3.2 million rows, for a wallet with 833 entries: the page query went from 0.7 s to under 0.01 s, page 41 from 0.7 s to 0.01 s, and the count from 0.5 s to under 0.01 s.

**Deploying.** Run the migration before the new code; it speeds up the previous version too. Writes continue during the build (`LOCK=NONE`): with 4 clients writing to the 3.2 million row table, the slowest write took 40 ms. If a long transaction holds the table, the migration gives up after 5 seconds and can be run again. Production has about 50 million rows, so expect a longer build: run it at a quiet time, and check free disk space and replica lag first.

**Data in production.** None corrupted.

**Tests.** `api/tests/integration/transaction-history.test.ts` checks the query plans and the number of queries, not timings.

## LP-107: the dashboard shows an old balance or another loan

**Root cause.** The web app cached every loan under the same key (`['loan']`), so opening one loan showed whichever was loaded last until the right one arrived. After a repayment nothing in the cache was refreshed, and the wallet counts as fresh for 60 seconds. The API and database were correct.

**Fix.** Each loan has its own cache key. A repayment refreshes the loan, the list of loans, the wallet and the transactions. This also happens when the request fails, because the money may have moved before the connection dropped. The amount box changes to what is left of the instalment.

**Why not the obvious alternative.** Reloading the page after a repayment would hide the old balance, but loans would still share a key. Turning the cache off would make every page load from scratch.

**Data in production.** Nothing stored was wrong. A borrower with two open loans (LP-108) could be shown one and repay the other. The money still reduced their own debt, and the records cannot show what they intended, so support should handle any complaint individually.

**Tests.** `web/tests/loan-repayment.test.tsx`.

# Problems outside the tickets

Found while fixing the tickets. Each one broke a rule in the README or put money at risk, so they are fixed here too, with failing tests committed first.

## Funding webhook: anyone could credit a wallet

**Root cause.** The README says the provider signs every call, but the API never checked `X-Provider-Signature`. Anyone who could reach `/webhooks/funding` could add money to any wallet. Separately, the API accepts provider references of up to 80 characters while the ledger column held 64, so a longer one always failed and that salary never arrived.

**Fix.** The signature is checked against the raw request body, in constant time, before anything else is read; a wrong or missing one gets a 401. The API refuses to start without `PROVIDER_WEBHOOK_SECRET` unless `NODE_ENV` is explicitly `development` or `test`. In those two, an empty secret means signatures are not checked. `ledger_entries.reference` is widened to 80, a metadata-only change that does not block writes.

**Why not the obvious alternative.** Allowing only the provider's IP addresses breaks when they change and does not prove the message is unaltered. Hashing the parsed JSON again would reject genuine messages that are formatted differently.

**Deploying.** Set `PROVIDER_WEBHOOK_SECRET` first and run the migration before the new code. The previous version accepts unsigned messages until it is drained, so restrict the route to the provider at the network until then.

**Data in production.** The database cannot show which credits were fake. Compare every `funding_events` row with the provider's settlement report, starting with this query's result, which the seed returns nothing for. Reverse a fake credit with a debit entry in the ledger, in one transaction with the balance; never delete the row. Also ask the provider for references longer than 64 characters: those customers were never credited.

```sql
SELECT l.id, l.wallet_id, l.reference, l.amount, l.created_at
FROM ledger_entries l
LEFT JOIN funding_events f ON f.provider_reference = l.reference
WHERE l.category = 'funding' AND f.id IS NULL;
```

**Tests.** `api/tests/integration/webhook-signature.test.ts` and `api/tests/unit/config.test.ts`.

## Repayments: a retry was charged twice

**Root cause.** Repayments had no `Idempotency-Key`, so a repayment sent again after a lost connection was a second repayment. This is LP-102 in another place.

**Fix.** Repayments accept the header with the same rules as transfers, through one shared helper (`respond-once.ts`). The dashboard sends a key and retries safely when the connection drops.

**Why not the obvious alternative.** Requiring the header would refuse repayments from mobile version 3. Refusing two equal amounts close together would block genuine repayments. Mobile stays unprotected until it sends a key.

**Data in production.** The money still reduced the borrower's own debt. This lists pairs worth checking if a borrower complains; equal repayments within a minute can be intended:

```sql
SELECT a.loan_id, a.reference AS first_reference, b.reference AS second_reference, b.amount
FROM repayments a
JOIN repayments b ON b.loan_id = a.loan_id AND b.id > a.id AND b.amount = a.amount
  AND b.source = 'manual' AND a.source = 'manual'
  AND b.created_at <= a.created_at + INTERVAL 1 MINUTE;
```

**Tests.** `api/tests/integration/repayment-idempotency.test.ts` and `web/tests/loan-repayment.test.tsx`.

## Records dated by the database

**Root cause.** Ledger entries, transfers, repayments, loans, salary credits and new accounts took `created_at` or `received_at` from the database, although the README says business time comes only from `clock.ts`. With `CLOCK_START` set, histories showed the wrong dates and a transfer's receipt disagreed with its own ledger entry.

**Fix.** These dates are now set from the application clock. `updated_at` is still set by the database, because no business rule reads it.

**Why not the obvious alternative.** Changing the database server's time would affect everything else that uses it.

**Data in production.** None wrong, because `CLOCK_START` is for staging.

**Tests.** `api/tests/integration/app-clock.test.ts`.

## Signup: two taps ended in a 500

**Root cause.** Both requests passed the check for an existing account, and the second then broke the unique rule on `users`.

**Fix.** The second gets the same `409 USER_EXISTS` as any repeated signup. Removing the first check and relying only on the unique rule would call Karma for every repeat.

**Data in production.** None corrupted; the unique rule always prevented a second account.

**Tests.** `api/tests/integration/auth.test.ts`.

# Release check

I restored the original seed, ran all migrations on it and ran the original API and this version against it at the same time. Balances and amounts owed agreed after salary credits and repayments through each, and no new difference between balances and ledger appeared.

Order: set `JWT_SECRET` and `PROVIDER_WEBHOOK_SECRET`; run the migrations; deploy the API, worker and web; drain the previous version; run the `_contract_` migration; then make the data repairs described above.

# Not fixed

All ten tickets are fixed. The old data they left behind is not repaired, because finance or risk should approve moving customers' money: 9 wallet balances (LP-101), 12 double payments (LP-102) and 4 second loans (LP-108) in the seed.

What I would check next, most important first:

1. **Contract migrations in the image.** The production image runs every migration when a container starts, including `_contract_` ones, which the README says must wait. Confirm how the pipeline separates them. The one contract migration here is harmless if it runs early, but it would miss loans the previous version creates afterwards, and Knex will not run it a second time; those would need the same correction in a new migration.
2. **Salary credits for unknown accounts.** They get a 200, so the provider never retries, and only a log line remains. They should be stored for support to resolve.
3. **Suspended users.** Suspension is checked only at login, so an existing token works for up to 12 hours.
4. **Balances against the ledger, every night.** The LP-101 query as a daily alert would have caught that ticket on its first day.
5. **One open loan per borrower as a database rule**, once the four double loans are settled.
6. **Smaller ones.** Request bodies over 100 KB get a 500 instead of a 413, and `npm run lint` fails because ESLint is not installed.
