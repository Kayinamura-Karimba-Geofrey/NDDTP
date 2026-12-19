# Local six-service stack

Run these commands from NDDP-BACKEND with Node 24 and Docker Compose v2 installed.

```sh
node scripts/compose-env.mjs
docker compose --env-file .env.compose build gateway
docker compose --env-file .env.compose up --pull never --wait
```

The first command generates local secrets once and refuses to overwrite an existing file.
Keep .env.compose with the database volume. The gateway image is shared by all seven Node processes.
On a new Docker host, pull postgres:16-alpine and redis:7-alpine before using --pull never.
Only the gateway is published at http://127.0.0.1:3000. Set DEV_GATEWAY_PORT to change it.
The Vite frontend can use its usual proxy with VITE_ENABLE_MOCK_API=false.

For demo accounts on a fresh local stack only, add SEED_DEMO=true to .env.compose before startup.
Then run the following command once. It sets the shared demo passwords.

```sh
docker compose --env-file .env.compose exec auth npm run seed -w @nddtp/auth-service
```

Stop with `docker compose --env-file .env.compose down`. PostgreSQL keeps six separate databases
in a named volume. This local stack uses a shared database owner and a development image with
build dependencies. RabbitMQ is optional here. Set up a broker separately for event consumers.

After building the gateway image, `node scripts/compose-test.mjs` starts a separate temporary
project, runs the HTTP integration checks, and removes that project's containers and volume.
