# Fixes

## LP-106: transaction history accessible across accounts

**Root cause.** `GET /wallet/transactions` used the `walletId` query parameter without checking that it belonged to the caller, and put `sort` directly into `ORDER BY` (SQL injection). Separately, `JWT_SECRET` silently fell back to `secret`, so anyone could sign a token for any account.

**Fix.** Another user's `walletId` gets a 404, as other users' loans already do. `sort` accepts only `asc` or `desc`, and the query uses Knex's `orderBy` instead of raw SQL. The API refuses to start with a missing or default secret unless `NODE_ENV` is explicitly `development` or `test`. The dashboard no longer sends `walletId`.

**Why not the obvious alternative.** Simply ignoring `walletId` would return the caller's own history for a request about someone else's, hiding misuse, and would leave the injection and the forgeable tokens in place. Checking only for `NODE_ENV=production` would miss deployments that forget to set it, because it defaults to `development`. The check runs where tokens are signed, so migrations, jobs and the worker still run without the secret.

**Behaviour to know about.** A `sort` value other than `asc` or `desc` now gets a 422. Mobile v3 sends only `page` and `limit`, so it is unaffected. Set `JWT_SECRET` before deploying this version.

**Data in production.** No data is corrupted; this was exposure, not modification. To assess it, search the request logs for `/wallet/transactions` calls where `walletId` is not the caller's wallet or `sort` is not `asc` or `desc`. If the secret was ever missing or weak, rotate it, which signs everyone out. Forged tokens look valid in the logs, so also look for activity with no matching login.

**Tests.** `api/tests/integration/wallet-access.test.ts` and `api/tests/unit/config.test.ts`.
