# Local seventeen-service stack

Run these commands from NDDP-BACKEND with Node 24 and Docker Compose v2 installed.

```sh
node scripts/compose-env.mjs
docker compose --env-file .env.compose build gateway
docker compose --env-file .env.compose up --pull never --wait
```

The first command generates local secrets once and refuses to overwrite an existing file.
Keep .env.compose with the database volume. The gateway image is shared by all seventeen Node processes.
On a new Docker host, pull postgres:16-alpine and redis:7-alpine before using --pull never.
Only the gateway is published at http://127.0.0.1:3000. Set DEV_GATEWAY_PORT to change it.
The Vite frontend can use its usual proxy with VITE_ENABLE_MOCK_API=false.

For demo accounts on a fresh local stack only, add SEED_DEMO=true to .env.compose before startup.
Then run the following command once. It sets the shared demo passwords.

```sh
docker compose --env-file .env.compose exec auth npm run seed -w @nddtp/auth-service
```

Stop with `docker compose --env-file .env.compose down`. PostgreSQL keeps seventeen separate databases
in a named volume. This local stack uses a shared database owner and a development image with
build dependencies. RabbitMQ is optional here. Set up a broker separately for event consumers.

After building the gateway image, `node scripts/compose-test.mjs` starts a separate temporary
project, runs the HTTP integration checks, and removes that project's containers and volume.

## Browser checks

Install frontend dependencies with npm ci and build NDDP-FRONTEND with VITE_ENABLE_MOCK_API=false.
After building the development Docker image, run `node scripts/compose-test.mjs --browser`
from NDDP-BACKEND. It starts a preview server for the compiled frontend and launches Chromium.
Set CHROMIUM_PATH if Chromium is not installed at /usr/bin/chromium. Browser writes use only
the temporary Compose project. Do not build this test bundle with a remote gateway override.

To use local backend builds with temporary PostgreSQL and Redis containers, run
`npm run test:integration -- --browser` from NDDP-BACKEND after building the frontend.
Both browser runs check cancellation and use separate employee and reviewer sessions
to verify rejection, approval and reviewer comments.

For a volume initialized before Leave was added, start postgres first and run
`docker compose --env-file .env.compose exec postgres createdb -U postgres nddtp_leave`
once before starting the new service.

For an existing volume without Calendar, start postgres and run
`docker compose --env-file .env.compose exec postgres createdb -U postgres nddtp_calendar`
once before starting Calendar. New volumes include this database automatically.

For an existing volume without Training, start postgres and run
`docker compose --env-file .env.compose exec postgres createdb -U postgres nddtp_training`
once before starting Training. New volumes include this database automatically.

For an existing volume without Performance, start postgres and run
`docker compose --env-file .env.compose exec postgres createdb -U postgres nddtp_performance`
once before starting Performance. New volumes include this database automatically.

For an existing volume without Recruitment, start postgres and run
`docker compose --env-file .env.compose exec postgres createdb -U postgres nddtp_recruitment`
once before starting Recruitment. New volumes include this database automatically.

For an existing volume without Welfare, start postgres and run
`docker compose --env-file .env.compose exec postgres createdb -U postgres nddtp_welfare`
once before starting Welfare. New volumes include this database automatically.

For an existing volume without Inventory, start postgres and run
`docker compose --env-file .env.compose exec postgres createdb -U postgres nddtp_inventory`
once before starting Inventory. New volumes include this database automatically.

For an existing volume without Fleet, start postgres and run
`docker compose --env-file .env.compose exec postgres createdb -U postgres nddtp_fleet`
once before starting Fleet. New volumes include this database automatically.

For an existing volume without Procurement, start postgres and run
`docker compose --env-file .env.compose exec postgres createdb -U postgres nddtp_procurement`
once before starting Procurement. New volumes include this database automatically.

For an existing volume without Finance, start postgres and run
`docker compose --env-file .env.compose exec postgres createdb -U postgres nddtp_finance`
once before starting Finance. New volumes include this database automatically.

For an existing volume without Visitor, start postgres and run
`docker compose --env-file .env.compose exec postgres createdb -U postgres nddtp_visitor`
once before starting Visitor. New volumes include this database automatically.
