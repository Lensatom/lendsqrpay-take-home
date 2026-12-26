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

Make each random value with `openssl rand -hex 32`. Deploy `mysql`, `redis` and `karma` first, then `api`, then `worker`. Generate a public domain for `api` only, on port 4000.

## 2. Sample data

Do this once. **It erases the database it points to.** Turn on public access (TCP proxy) for `mysql`, and run this with the address and port Railway shows:

```bash
docker compose exec -e DB_HOST=<address> -e DB_PORT=<port> -e DB_USER=lendsqrpay \
  -e DB_PASSWORD=<password> -e DB_NAME=lendsqrpay api npm run seed
```

Then turn public access off again. The workers charge the late fees within 15 minutes.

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
