# Production deployment on Render and Neon

Use the custom Blueprint path `render.production.yaml` for the seventeen-service stack.
It creates **nineteen paid resources** in Oregon. Review pricing, data residency and access
requirements before applying it. The repository's default `render.yaml` remains the earlier
four-resource configuration and cannot run the complete application.

## Deployment layout

- One Node 24 web service serves the compiled React frontend and the API gateway on one origin.
  The frontend uses /api/svc and the gateway forwards to private service addresses.
- Seventeen private Node 24 services run Auth, Authorization, User, Notification, Audit, Personnel, Leave, Calendar, Training, Performance, Recruitment, Welfare, Inventory, Fleet, Procurement, Finance and Visitor.
  They share a runtime image with separate entry points. No demo seeds are included.
- One private Render Key Value instance provides Redis for Auth. RabbitMQ is optional for the
  tested paths. Configure RABBITMQ_URL separately for broker consumers.
- Create seventeen separate PostgreSQL databases on Neon. Give each service its own database role
  with migration rights on its own database only. The Blueprint does not create these databases.

## Release procedure

1. Test with the local verification commands below. Back up existing databases before upgrades.
2. In Render, create a Blueprint from the production YAML path and review the resource plan.
   Enter the corresponding DATABASE_URL for each private service when prompted. Use the full
   PostgreSQL URI with percent-encoded credentials and the database name. Leave certificate
   validation enabled. The launcher enforces verify-full on PostgreSQL connections.
3. The environment groups generate shared JWT verification and internal service secrets.
   Only Auth receives the refresh secret. Preserve the group values across deploys.
   The launcher expands private hostport references into the internal API URLs.
4. TypeORM applies pending migrations at startup. Verify the seventeen upstreams using the gateway's
   /health/services response. The registry also contains planned services, so check the
   individual entries. The web health check /health reports gateway liveness only.
5. Provision the initial administrator through your approved identity process before enabling
   access. Auth needs an active credential, User needs the matching profile, and Authorization
   needs the SUPER_ADMIN assignment for the same user ID. An empty deployment has no login.
   Do not run development seed commands against live databases.
6. Check sign-in, MFA, read permissions, revocation and audit delivery in staging. Review the
   remaining demo-only modules and external delivery requirements before user rollout.
   Private HTTP traffic relies on Render's private network. Evaluate internal encryption
   and audit retention requirements separately.

Automatic code deploys are off. Release the private services before the web service.
When updating an existing Blueprint, set new secrets manually in the Render dashboard.
To roll back, restore compatible images and use the database backups if migrations are
incompatible. Test rollback on staging first.

## Local release verification

The manual GitHub Actions workflow **Verify production images** runs the same tests without deploying.

Run from the repository root with Docker Compose, Node 24, OpenSSL, Chromium and frontend
dependencies installed. This test creates disposable databases and a short-lived local TLS
certificate. It seeds fixtures using the development image, then switches to both production
images before running HTTP and browser checks. No cloud resources are needed.

```sh
docker pull postgres:16-alpine
docker pull redis:7-alpine
docker build -t nddtp-platform-dev:local -f NDDP-BACKEND/Dockerfile.dev NDDP-BACKEND
docker build -t nddtp-services:verify -f NDDP-BACKEND/Dockerfile.services NDDP-BACKEND
docker build -t nddtp-web:verify -f Dockerfile.web .
node NDDP-BACKEND/scripts/compose-test.mjs --production --browser
```

See the [Render Blueprint reference](https://render.com/docs/blueprint-spec) for property
references and secret synchronization.

---

## Legacy deployment (Render + Neon)

`render.yaml` is a Render Blueprint that deploys four resources:

| Resource | Type | Notes |
|----------|------|-------|
| `nddtp-api-gateway` | Docker web service | Built from `NDDP-BACKEND/api-gateway/Dockerfile` |
| `nddtp-auth-service` | Docker web service | Built from `NDDP-BACKEND/services/auth-service/Dockerfile` |
| `nddtp-frontend` | Static site | `npm run build` in `NDDP-FRONTEND`, SPA rewrite to `index.html` |
| `nddtp-redis` | Redis | Sessions and cache for auth-service |

Postgres is hosted on **Neon**, not Render.

## Secrets — set in the Render dashboard, never in git

Variables marked `sync: false` in `render.yaml` must be set by hand under
*Service → Environment*:

| Service | Variable | Value |
|---------|----------|-------|
| auth-service | `DATABASE_URL` | Neon pooled connection string (`...?sslmode=require`) |
| api-gateway | `SERVICE_URL_AUTH` | Public URL of auth-service, e.g. `https://nddtp-auth-service.onrender.com` |
| api-gateway | `CORS_ORIGINS` | Frontend origin, e.g. `https://nddtp-frontend.onrender.com` |

`JWT_ACCESS_SECRET` and `JWT_REFRESH_SECRET` are generated by Render. auth-service refuses
to start in production without them, so a misnamed variable fails loudly instead of
falling back to a public default secret.

## Database

- TLS certificates are verified by default. Neon uses publicly trusted certificates, so leave
  `DB_SSL_REJECT_UNAUTHORIZED` unset. Set it to `false` only for a self-signed local database.
- TypeORM `synchronize` is always off. Apply schema changes with migrations:
  ```bash
  cd NDDP-BACKEND/services/auth-service
  DATABASE_URL='<neon url>' NODE_ENV=production npm run migration:run
  ```
  Or set `DB_RUN_MIGRATIONS=true` on the service to run pending migrations at boot.
- `npm run seed` creates demo accounts with a public password and refuses to run when
  `NODE_ENV=production`. Do not override this with `ALLOW_DEMO_SEED=true` against a real database.
- Connection retries (10 × 5s) are there because Neon and Render free instances cold-start.

## Free plan caveats

Render free web services spin down after ~15 minutes idle; the first request afterwards
takes 30–60s while the gateway and auth-service boot and reconnect to Neon. Expect the
frontend's first login after idle to be slow or to time out once. Upgrade the plan, or add an
external uptime ping to `/health`, if that matters.

## Rotating a leaked credential

1. Rotate it at the provider (Neon → *Roles → Reset password*).
2. Update the Render environment variable and redeploy.
3. Removing the value from git does not revoke it: it remains in history and in any clone.
