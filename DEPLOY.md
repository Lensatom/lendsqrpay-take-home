# Hosting

The website runs on Vercel. Everything else runs in one Railway project, with 2 API and 2 worker instances. Both use free plans, so do not add a card or choose **Upgrade** on either site.

| Service | Root directory | Instances |
| --- | --- | --- |
| `mysql` | `/infra/railway/mysql` | 1 |
| `redis` | `/infra/railway/redis` | 1 |
| `karma` | `/tools/adjutor-mock` | 1 |
| `api` | `/api` | 2 |
| `worker` | `/api` | 2 |
| Website (Vercel) | `web` | managed by Vercel |

Railway builds each service from the `Dockerfile` in its root directory. These settings are entered in the dashboard, under **Settings**:

| Setting | `api` | `worker` |
| --- | --- | --- |
| Pre-deploy command | `node dist/db/migrate.js latest` | none |
| Start command | `node dist/server.js` | `node dist/worker.js` |
| Replicas | 2 | 2 |
| Healthcheck path | `/health/ready` | none |
| Draining seconds | 20 | 15 |

Migrations run once per release, in the API's pre-deploy step, so the two instances never race to run them.

All five services build from this one repository, so without watch paths every push redeploys all of them together. The API's migration step can then start before MySQL is accepting connections and fail with `ECONNREFUSED`. Set these under **Settings**, **Watch Paths**, so a push redeploys only what it changed:

| Service | Watch path |
| --- | --- |
| `mysql` | `/infra/railway/mysql/**` |
| `redis` | `/infra/railway/redis/**` |
| `karma` | `/tools/adjutor-mock/**` |
| `api` and `worker` | `/api/**` |

If the API's deploy still fails this way, redeploy `api` alone once MySQL is up.

## 1. Railway

Create an empty project. Add five empty services with the names above, and set each one's root directory, settings and variables **before** connecting the GitHub repository. Put them all in the same US East region, which is close to Vercel's default.

**mysql.** Attach a volume at `/var/lib/mysql-volume`.

```
MYSQL_DATABASE=lendsqrpay
MYSQL_USER=lendsqrpay
MYSQL_PASSWORD=<random>
MYSQL_ROOT_PASSWORD=<random>
```

**redis.** No variables and no volume.

**karma.**

```
PORT=4010
```

**api and worker.** Both need these:

```
NODE_ENV=production
DB_HOST=${{mysql.RAILWAY_PRIVATE_DOMAIN}}
DB_USER=${{mysql.MYSQL_USER}}
DB_PASSWORD=${{mysql.MYSQL_PASSWORD}}
DB_NAME=${{mysql.MYSQL_DATABASE}}
DB_POOL_MAX=10
DB_PRIVATE_NETWORK=true
REDIS_URL=redis://${{redis.RAILWAY_PRIVATE_DOMAIN}}:6379
AUTO_REPAY_ENABLED=true
```

**api only.**

```
PORT=4000
JWT_SECRET=<random>
PROVIDER_WEBHOOK_SECRET=<random>
ADJUTOR_BASE_URL=http://${{karma.RAILWAY_PRIVATE_DOMAIN}}:4010/v2
```

`DB_PRIVATE_NETWORK=true` lets the app fetch MySQL's public key without TLS. That is safe here only because Railway encrypts traffic between services. Never set it for a database reached over the internet.

Make each random value with `openssl rand -hex 32`. Deploy `mysql`, `redis` and `karma` first, then `api`, then `worker`. Generate a public domain for `api` only, on port 4000.

## 2. Sample data

Do this once. **It erases the database it points to.** It runs inside Railway, so the database is never opened to the internet.

1. Change the pre-deploy command of `api` to `sh -c "node dist/db/migrate.js latest && node dist/db/seeds/run.js"` and deploy.
2. As soon as that deploy succeeds, change it back to `node dist/db/migrate.js latest` and deploy again. **If you leave it, every later deploy erases the data.**

The workers charge the late fees within 15 minutes.

## 3. Vercel

Import the repository, set the root directory to `web`, and add one variable, with no slash at the end:

```
API_URL=https://<the api's Railway domain>
```

The Vercel address is the App URL.

## 4. Check

- `https://<api domain>/health/ready` answers `{"status":"ok"}` with the database and cache up.
- Railway shows 2 running instances of `api` and of `worker`, and each worker logs `worker started`.
- Sign in as `tunde@lendsqrpay.test` with `Password123!`, open the loan, turn on Auto-repay and make a small repayment.

## Limits

The whole stack was rehearsed locally in production mode with 1 GB of memory and 2 CPUs per service, which are the Railway trial's limits. After loading the sample data and charging late fees:

| | Used | Trial limit |
| --- | --- | --- |
| MySQL disk | 293 MB | 500 MB |
| MySQL memory | 306 MB | 1 GB |
| Each API or worker | 26 to 39 MB | 1 GB |

MySQL is a single instance without backups, which suits a demonstration and not real money.
