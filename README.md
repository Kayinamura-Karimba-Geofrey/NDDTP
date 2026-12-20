# NDDTP — National Defence Digital Transformation Platform

| Folder | Description |
|--------|-------------|
| [NDDP-BACKEND](./NDDP-BACKEND/) | API gateway, NestJS Auth and fifteen Node.js platform services |
| [NDDP-FRONTEND](./NDDP-FRONTEND/) | React 19 enterprise web application |

The gateway registers 35 service keys. Seventeen have implementations in this repository.
Auth uses PostgreSQL and Redis. User, Authorization, Audit, Notification, Personnel, Leave, Calendar, Training, Performance, Recruitment, Welfare, Inventory, Fleet, Procurement and Finance use NestJS and PostgreSQL. See the platform guide for individual service requirements.
The remaining services require external upstreams or mock mode.

For a live local login, use Node 24 and configure the same JWT_ACCESS_SECRET (32+ characters) in Auth and the fifteen services.
Share a separate INTERNAL_SERVICE_KEY (32+ characters) between Auth, Authorization and Audit.
Follow the [platform service guide](NDDP-BACKEND/services/platform/README.md) to start each process.
For the development accounts below, set NODE_ENV=development and SEED_DEMO=true for those processes.
Set VITE_ENABLE_MOCK_API=false for live queries. Some screens still use static demo data.

## Backend

See the [Docker Compose guide](NDDP-BACKEND/docs/compose.md) to run all seventeen services locally.

```bash
cd NDDP-BACKEND
npm install

# Auth service (port 3001) — needs Postgres + Redis
npm run integration:infra   # Docker Postgres (auth DB on :5433) + Redis
cd services/auth-service
cp .env.example .env         # then set DB_PORT=5433 for the Docker DB
npm run migration:run && npm run seed
npm run start:dev

# API Gateway (port 3000 — required for frontend integration)
cd ../..
npm run gateway:install
npm run gateway:dev
```

### Integration tests

With Node 24, Docker and both backend and gateway dependencies installed, run
`npm run test:integration` from NDDP-BACKEND. This builds the gateway and all seventeen services,
starts disposable PostgreSQL and Redis containers on loopback, and seeds isolated test accounts.
It checks authentication, MFA, permissions, personnel, audit, in-app delivery, leave, private events, training enrolment, performance reviews, recruitment, welfare assistance, inventory, fleet trips, role administration, procurement, invoices, refresh and logout
through HTTP. It does not require your local .env files or a running development stack.

## Frontend

```bash
cd NDDP-FRONTEND
cp .env.example .env
npm install && npm run dev
```

The Vite dev server proxies `/api/*` to the API Gateway at `http://localhost:3000`.

Demo accounts (development only — seeded by `npm run seed`, never in production):
`admin@mod.gov.rw` / `Nddtp@Mod2026!`, MFA test `mfa@mod.gov.rw` → OTP `123456`.

## Deployment

See [DEPLOYMENT.md](./DEPLOYMENT.md) for the seventeen-service production Blueprint in render.production.yaml and local release checks.

## Security

- Never commit `.env` files or credentials; set secrets in the Render dashboard.
- VS Code automatic tasks are disabled for this workspace (`.vscode/settings.json`). Do not
  re-enable them — this repo has previously been targeted by a fake-font `folderOpen` task dropper.
