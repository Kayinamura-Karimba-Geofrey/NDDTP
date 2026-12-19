# Platform services

Run npm ci from NDDP-BACKEND with Node 24. From services/platform, run npm test or start each process in its own terminal.
Export JWT_ACCESS_SECRET (at least 32 characters, identical to Auth), and match JWT_ISSUER and JWT_AUDIENCE if customized.
For local fixtures only, export NODE_ENV=development and SEED_DEMO=true. Use fresh databases when leaving demo mode.
The remaining legacy processes each use its own SQLite file in the working directory. Override DB_FILE with a persistent path per process.
Defaults bind to loopback. Set HOST and PORT for container networking. Keep the database directory private.
These single-instance services require persistent storage and are not configured for Render.

Run npm run build before starting NestJS services. Set DATABASE_URL to a dedicated PostgreSQL database per migrated service.
TypeORM runs migrations on startup. For tests only, set TEST_DATABASE_URL to a fresh disposable database.
For a one-time migration, stop the old process, back up the SQLite file, then use npm run user -- import /absolute/path/user.sqlite
with an empty target database. The importer reads the SQLite file without modifying it. Any conflict rolls back the entire import.
Verify counts and /api/v1/health/ready before switching traffic. Retain the backup for rollback.

Run npm run user with PostgreSQL on port 3003. GET /api/v1/users/me uses the token subject.
Reading /users, /users/:id and /departments requires users.read or SUPER_ADMIN.
Provision profiles with IDs matching Auth userId. Department codes serve as display names until an organization directory is available.

Run npm run authorization with PostgreSQL on port 3002. Set INTERNAL_SERVICE_KEY (32+ characters) in both Auth and Authorization. Keep /internal routes private.
Provision assignments by userId and roleCode in PostgreSQL. The policy in src/authorization.ts grants no directory access to ordinary employees.
Only the demo seed creates initial roles automatically. Changes to assignments take effect for API access when a new token is issued.

Run npm run audit with PostgreSQL on port 3005 with INTERNAL_SERVICE_KEY. In Auth set AUDIT_SERVICE_URL=http://127.0.0.1:3005/api/v1
to forward event metadata. Delivery is best effort with a 1.5 second timeout and no retries.
Audit readers need audit.read. Failed logins and account locks also appear in /security-events.

Run npm run notification with PostgreSQL on port 3004. With notification.manage, POST /api/v1/broadcasts with title, body and recipientIds (up to 250 provisioned user IDs).
Recipients can POST /notifications/:id/read or POST /preferences with inAppEnabled. Delivery means a local inbox entry was created.
Announcements require audience ALL, title, category and expiryDate. External channels, retry workers and scheduling are not implemented.

Run npm run personnel on port 3006. Personnel reads require personnel.read, writes require personnel.write.
SUPER_ADMIN has both. Create with firstName, lastName, employeeNumber and serviceNumber. PUT updates selected fields.
Related records require personnelId except units and positions. Transfer and promotion records are historical entries and do not apply approvals or change the profile automatically.
