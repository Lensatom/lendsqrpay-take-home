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
