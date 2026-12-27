# LendsqrPay

LendsqrPay is a wallet and consumer loan service. Borrowers hold an NGN wallet, send money to other LendsqrPay accounts, take short loans that are paid straight into the wallet, and repay them from the wallet balance.

This repository holds the whole product:

| Path | What it is |
| --- | --- |
| `api/` | REST API and background worker. Node.js 22, TypeScript, Express 5, Knex, MySQL 8, Redis |
| `web/` | Borrower dashboard. Next.js 16 (App Router), React 19, TanStack Query, Tailwind CSS 4, shadcn/ui |
| `tools/adjutor-mock/` | Local stand-in for the Adjutor Karma blacklist API |
| `infra/` | Local infrastructure config |
| `postman/` | Postman collection with every endpoint |

## Live app

**https://ayomide-atayero-lendsqrpay.vercel.app**

Sign in as `tunde@lendsqrpay.test` with `Password123!`. This borrower has an overdue loan with a late fee, so the loan page shows the repayment schedule, the Auto-repay switch and its attempts. The data is the sample dataset, not real customers.

The website runs on Vercel, and 2 API and 2 worker instances run on Railway with MySQL and Redis. See `DEPLOY.md`.

## Quick start

You need Docker with Compose v2.

```bash
make up      # builds and starts mysql, redis, adjutor-mock, api, worker, web
make seed    # loads the sample dataset (about 10 seconds)
```

Then open http://localhost:3000 and sign in.

| Account | Email | Password |
| --- | --- | --- |
| Demo borrower | `demo@lendsqrpay.test` | `Password123!` |
| Second borrower | `tunde@lendsqrpay.test` | `Password123!` |

Every seeded user has the same password. Re-running `make seed` resets the data.

### Without Docker

```bash
cd api
cp .env.example .env          # point DB_* and REDIS_URL at your own MySQL 8 and Redis
npm ci
npm run migrate
npm run seed
npm run dev                   # http://localhost:4000
npm run dev:worker            # in another terminal

node ../tools/adjutor-mock/server.mjs   # http://localhost:4010

cd ../web
cp .env.example .env.local
npm ci
npm run dev                   # http://localhost:3000
```

`JWT_SECRET` must be set to a private value unless `NODE_ENV` is explicitly `development` or `test`. Without it the API refuses to start; migrations, jobs and the worker do not need it.

The same goes for `PROVIDER_WEBHOOK_SECRET`. In development and tests it may be left empty, and funding webhooks are then accepted without a signature.

## Tests

```bash
make test
```

or, from each package, `npm test`. API tests run against a real MySQL database named `lendsqrpay_test`, which the test setup migrates automatically. The web package uses Vitest with Testing Library.

To measure Auto-repay's 08:00 run with 20,000 due instalments (this erases `lendsqrpay_test`, so do not run it alongside the tests):

```bash
docker compose exec -e DB_HOST=mysql api npm run measure:auto-repay
```

## Sample data

The seed script (`api/src/db/seeds`) builds a deterministic snapshot shaped like production:

- 40,000 users, each with one wallet
- 50,000 ledger entries across funding, transfers, fees, disbursements and repayments
- about 6,900 loans: 3,000 overdue, 2,400 active, 1,500 closed

Production holds roughly 50 million ledger rows, so local timings are much smaller than what borrowers see. Use `EXPLAIN` and query counts as well as wall-clock time when you look at performance.

## Architecture

### API

```
api/src
├── app.ts                  Express app: middleware, routers, error handling
├── server.ts               HTTP entry point with graceful shutdown
├── worker.ts               Background worker (overdue sweep, late fees, Auto-repay)
├── config/                 Environment parsing with zod
├── db/                     Knex and Redis clients, migrations, seed
├── integrations/adjutor/   Karma blacklist client
├── jobs/                   Work run by the worker
├── lib/                    Money, dates, ids, errors, logger
├── middleware/             Auth, validation, rate limiting, request context
└── modules/
    ├── auth/               Signup, login, JWT
    ├── wallets/            Wallet summary, ledger, transaction history
    ├── transfers/          Wallet to wallet transfers and fees
    ├── idempotency/        Stored responses for retried requests
    ├── loans/              Applications, schedules, loan views
    ├── repayments/         Manual repayments
    ├── auto-repay/         Collecting instalments from the wallet when they are due
    ├── notifications/      In-app messages
    ├── webhooks/           Funding notifications from the collections provider
    └── health/             Liveness and readiness
```

Money is stored as `DECIMAL(18,2)` naira. `ledger_entries` is the record of every movement of money; each wallet's balance should always equal the sum of its ledger entries. A loan's repayment schedule lives in the `loans.schedule` JSON column.

### Database design

```mermaid
erDiagram
    users ||--|| wallets : "has one"
    users ||--o{ loans : borrows
    users ||..o{ idempotency_keys : "retries safely with"
    users ||..o{ notifications : receives
    wallets ||..o{ ledger_entries : "is the sum of"
    wallets ||--o{ transfers : "sends and receives"
    wallets ||--o{ funding_events : "is credited by"
    wallets ||--o{ loans : "is paid into"
    loans ||--o{ repayments : "is repaid by"
    loans ||..o{ late_fee_charges : "is charged"
    loans ||..o| auto_repay_settings : "is switched on by"
    loans ||..o{ auto_repay_attempts : "is collected by"
    auto_repay_attempts ||..o| notifications : reports

    users {
        bigint id PK
        varchar email UK
        varchar phone UK
        enum status "active, suspended"
    }
    wallets {
        bigint id PK
        bigint user_id FK, UK
        varchar account_number UK
        decimal balance
        enum status "active, frozen"
    }
    ledger_entries {
        bigint id PK
        bigint wallet_id
        enum direction "credit, debit"
        decimal amount
        enum category
        varchar reference
    }
    transfers {
        bigint id PK
        varchar reference UK
        bigint sender_wallet_id FK
        bigint receiver_wallet_id FK
        decimal amount
        decimal fee
    }
    funding_events {
        bigint id PK
        varchar provider UK "unique with provider_reference"
        varchar provider_reference UK
        bigint wallet_id FK
        decimal amount
    }
    loans {
        bigint id PK
        varchar reference UK
        bigint user_id FK
        bigint wallet_id FK
        decimal total_repayable "with late fees"
        decimal amount_paid
        enum status "active, overdue, closed"
        json schedule "the instalments"
        date next_due_date
    }
    repayments {
        bigint id PK
        varchar reference UK
        bigint loan_id FK
        bigint wallet_id FK
        decimal amount
        enum source "manual, auto_collect"
    }
    late_fee_charges {
        bigint id PK
        varchar loan_reference UK "unique with instalment and day"
        tinyint instalment_number UK
        date fee_date UK
        decimal unpaid_principal
        decimal daily_rate
        decimal amount
        smallint rule_version
    }
    auto_repay_settings {
        bigint loan_id PK
        boolean enabled
        timestamp next_attempt_at
    }
    auto_repay_attempts {
        bigint id PK
        bigint loan_id UK "unique with scheduled_at"
        timestamp scheduled_at UK
        decimal amount_attempted
        decimal amount_collected
        enum result "null until finished"
        timestamp lease_until
    }
    notifications {
        bigint id PK
        bigint user_id
        bigint auto_repay_attempt_id UK
        varchar title
        varchar message
    }
    idempotency_keys {
        bigint id PK
        bigint user_id UK "unique with claim_key"
        varchar claim_key UK
        varchar request_hash
        json response_body
    }
```

Solid lines are foreign keys. Dotted lines are references the database does not enforce. The unique keys do the important work: they are what stops a transfer, a salary credit, a day's late fee or an Auto-repay attempt from happening twice when several instances run at once.

### Web

The dashboard follows atomic design:

```
web/components
├── atoms/       shadcn/ui primitives and the smallest pieces (Button, Input, Money, Logo)
├── molecules/   small compositions (FormField, StatTile, TransactionItem, NavLink)
├── organisms/   feature blocks (TransferForm, TransactionsList, RepaymentSchedule, Sidebar)
└── templates/   page layouts (AuthTemplate, DashboardTemplate)
```

Pages under `web/app` compose templates and organisms. Data fetching lives in `web/hooks`. `components.json` points shadcn's `ui` alias at `components/atoms`, so `npx shadcn add <component>` drops new primitives in the right place.

The browser never sees the JWT. `app/api/session` exchanges credentials for an httpOnly cookie, and `app/api/backend/[...path]` forwards requests to the API with the token attached. `proxy.ts` redirects signed-out visitors to `/login`.

## Design decisions

The requirements leave some questions open. These are the answers chosen, and why.

| Question | Decision | Why |
| --- | --- | --- |
| Several instalments are late. What does Auto-repay collect? | All of them in one attempt, oldest first | Each unpaid one keeps adding fees, and repayments already settle the oldest first |
| The workers were down at 08:00 and 14:00. Do both attempts run later? | Only the latest one | Two attempts minutes apart would tell the borrower twice about the same payment |
| An attempt starts at 20:00 and finishes after midnight | It keeps the day it was scheduled for | It must not take an instalment that became due since |
| The borrower paid by hand before the slot | No attempt is recorded | Nothing was due, so there is nothing to report |
| An attempt keeps failing | After five interrupted tries it is recorded as `failed` and the next slot carries on | One broken loan must not block the others or retry for ever |
| Who charges late fees? | Only the job, never a repayment | The previous API version cannot charge them, so both versions always show the same debt |
| How long is a Karma result kept? | It is not kept: every loan application asks again | A one hour cache is allowed, but could lend to someone blacklisted within that hour |
| What if Karma is down? | Signup and loan applications answer 503 and ask the person to try again | Letting them in unchecked could admit someone on the blacklist |
| What about data that earlier bugs corrupted? | Reported with queries in `FIXES.md`, not changed | Moving customers' money needs approval from finance or risk |

`FIXES.md` explains each ticket, and `DESIGN.md` explains late fees and Auto-repay.

## Conventions and contracts

These are rules the rest of the business relies on. Changes must keep them true.

**Time.** Business logic reads the time from `src/lib/clock.ts`, never from `new Date()` or the database's `NOW()`. Setting `CLOCK_START` (an ISO timestamp) starts the API, worker and jobs at that instant, and time moves forward from there; staging uses this to rehearse month-end and due dates. Business days are Africa/Lagos calendar days.

**Money.** Amounts at the API boundary are NGN with at most 2 decimal places. Any amount we compute (fees, interest, instalments, splits) rounds half up to the nearest kobo. For every wallet, the balance equals the sum of its ledger entries at all times.

**Idempotency.** `POST /wallet/transfers` takes an `Idempotency-Key` header. For 24 hours, a request with the same key and the same body gets the same status and body as the first response, including 4xx errors. The same key with a different body gets `422 IDEMPOTENCY_KEY_REUSED`. While the first request is still being processed, a repeat gets `409 IDEMPOTENCY_REQUEST_IN_PROGRESS`. 5xx responses are not stored. `POST /loans/:id/repayments` follows the same rules when the header is sent; there it is optional, because older clients do not send it.

**Mobile compatibility.** Version 3 of the mobile app is in the stores and cannot be updated for six weeks. It calls `GET /wallet/transactions?page=&limit=` and reads `data[]` and `meta { page, limit, total, pages }`. That request and response shape must keep working.

**Compliance.** We must never lend to an identity that Karma blacklists. A Karma result older than one hour must not be used for a lending decision. Signup must respond within 5 seconds.

**Funding webhook.** The collections provider signs every call with `X-Provider-Signature: sha512=<hex>`, an HMAC-SHA512 of the raw request body keyed with `PROVIDER_WEBHOOK_SECRET`. It retries any non-2xx response for up to 24 hours.

**Migrations.** Migrations run against live production data during deploys, while the previous version of the API is still serving traffic. Migrations that may only run once the previous version is fully drained go in files whose name contains `_contract_`; the pipeline runs those in a separate, later step.

**Jobs.** `npm run job -- <name>` runs a background job once, for example `npm run job -- mark-overdue` or `npm run job -- accrue-late-fees`. The worker runs the same jobs on a schedule: at the start of each Lagos day and every 15 minutes.

**Late fees.** An overdue instalment is charged 0.5% of its unpaid principal for each Lagos day after its due date, up to 20% of the instalment. Repayments settle the oldest instalment first and, within it, late fees, then interest, then principal. In the database, `loans.total_repayable` and each instalment's `amount` include the fees charged so far; the API returns them without fees. `late_fee_charges` holds one row per instalment per day. See `DESIGN.md`.

**Auto-repay.** Off unless `AUTO_REPAY_ENABLED=true`, which must be set for both the API and the worker. When it is off, its three endpoints answer 404 and nothing is collected. When it is on, `GET /loans/:id` also returns `autoRepay`, and the worker looks for due attempts every 2 seconds (`AUTO_REPAY_POLL_MS`). `auto_repay_settings` holds each loan's switch and next attempt, and `auto_repay_attempts` one row per loan and slot. Email and SMS are a stub behind `MessageChannel`. To try it locally, run `AUTO_REPAY_ENABLED=true docker compose up -d api worker`.

## API reference

Every endpoint can be tried from the [Postman collection](https://www.postman.com/atayerotommiwa-3824589/lendsqrpay/collection/zoqi9cf/lendsqrpay-api), which points at the live app. The same collection is in `postman/lendsqrpay.postman_collection.json`. Run **Log in (demo borrower)** first; the token is saved for the other requests.

All endpoints except `/auth/*`, `/health/*` and `/webhooks/*` need `Authorization: Bearer <token>`. Errors look like `{ "error": { "code", "message", "details?", "requestId" } }`.

| Method | Path | Notes |
| --- | --- | --- |
| `POST` | `/auth/signup` | Creates a user and wallet after a Karma blacklist check |
| `POST` | `/auth/login` | Returns a JWT and the user |
| `GET` | `/wallet` | Balance and account details |
| `GET` | `/wallet/transactions` | `page`, `limit`, `sort` (`asc` or `desc`) query params |
| `POST` | `/wallet/transfers` | Requires an `Idempotency-Key` header |
| `GET` | `/loans` | The borrower's loans |
| `POST` | `/loans` | `{ principal, tenureMonths }`; disburses into the wallet |
| `GET` | `/loans/:id` | Loan with its repayment schedule. Each instalment has `lateFee`, `lateFeePaid`, `interestPaid`, `principalPaid` and `outstanding` |
| `POST` | `/loans/:id/repayments` | `{ amount }`; debits the wallet. Optional `Idempotency-Key` header |
| `PUT` | `/loans/:id/auto-repay` | `{ enabled }`. Returns `enabled` and `nextAttempt` (`at`, `amount`) or `null` |
| `GET` | `/loans/:id/auto-repay/attempts` | Finished attempts, newest first |
| `GET` | `/notifications` | The borrower's 100 newest messages, newest first |
| `POST` | `/webhooks/funding` | Called by the collections provider when a wallet is funded |
| `GET` | `/health/live`, `/health/ready` | Probes |

## Local services

| Service | Port | Notes |
| --- | --- | --- |
| web | 3000 | Next.js dev server |
| api | 4000 | Reloads on change |
| adjutor-mock | 4010 | `POST /__control/latency {"ms": 2000}` changes response time, `POST /__control/mode {"mode": "ok" \| "error" \| "hang"}` simulates outages, `POST /__control/blacklist {"identity": "..."}` blacklists someone. `fraud@example.ng` and `08099999999` start blacklisted |
| mysql | 3306 | user `lendsqrpay` / `lendsqrpay`, root `root` |
| redis | 6378 | |
