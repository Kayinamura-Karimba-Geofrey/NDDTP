# Platform services

Run npm ci from NDDP-BACKEND with Node 24. From services/platform, run npm test or start each process in its own terminal.
Export JWT_ACCESS_SECRET (at least 32 characters, identical to Auth), and match JWT_ISSUER and JWT_AUDIENCE if customized.
For local fixtures only, export NODE_ENV=development and SEED_DEMO=true. Use fresh databases when leaving demo mode.
Each process uses its own SQLite file in the working directory. Override DB_FILE with a persistent path per process.
Defaults bind to loopback. Set HOST and PORT for container networking. Keep the database directory private.
These single-instance services require persistent storage and are not configured for Render.

Run npm run user on port 3003. GET /api/v1/users/me uses the token subject.
Reading /users, /users/:id and /departments requires users.read or SUPER_ADMIN.
Provision profiles with IDs matching Auth userId. Department codes serve as display names until an organization directory is available.
