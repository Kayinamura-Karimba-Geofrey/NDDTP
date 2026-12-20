# Platform services

Run npm ci from NDDP-BACKEND with Node 24. From services/platform, run npm test or start each process in its own terminal.
Export JWT_ACCESS_SECRET (at least 32 characters, identical to Auth), and match JWT_ISSUER and JWT_AUDIENCE if customized.
For local fixtures only, export NODE_ENV=development and SEED_DEMO=true. Use fresh databases when leaving demo mode.
Defaults bind to loopback. Set HOST and PORT for container networking.

Run npm run build before starting NestJS services. Set DATABASE_URL to a dedicated PostgreSQL database per migrated service.
TypeORM runs migrations on startup. For tests only, set TEST_DATABASE_URL to a fresh disposable database.
For a one-time migration, stop the old process, back up the SQLite file, then use npm run user -- import /absolute/path/user.sqlite
with an empty target database. Replace user with authorization, notification, audit or personnel to import the corresponding file. The importer reads the SQLite file without modifying it. Any conflict rolls back the entire import.
Verify counts and /api/v1/health/ready before switching traffic. Retain the backup for rollback.

Run npm run user on port 3003. GET /api/v1/users/me uses the token subject.
Reading /users, /users/:id and /departments requires users.read or SUPER_ADMIN.
Provision profiles with IDs matching Auth userId. Department codes serve as display names until an organization directory is available.

Run npm run authorization on port 3002. Set INTERNAL_SERVICE_KEY (32+ characters) in both Auth and Authorization, and the
Authorization, Audit and Notification URLs as for Leave. Keep /internal routes private.
Insert the first SUPER_ADMIN assignment by userId and roleCode in PostgreSQL; only the demo seed creates roles automatically.
After that, super administrators grant roles with `POST /api/v1/assignments` (`userId`, `roleCode`) and revoke them with
`POST /api/v1/assignments/revoke`, also from a user's page in the web app. Nobody changes their own roles, the last
SUPER_ADMIN cannot be revoked, and every change goes to Audit and notifies the user. The policy in src/authorization.ts
grants no directory access to ordinary employees. Changes take effect for API access when a new token is issued, so a
revoked role stays usable until the user's current access token expires (15 minutes by default).

Run npm run audit on port 3005 with INTERNAL_SERVICE_KEY. In Auth set AUDIT_SERVICE_URL=http://127.0.0.1:3005/api/v1
to forward event metadata. Delivery is best effort with a 1.5 second timeout and no retries.
Audit readers need audit.read. Failed logins and account locks also appear in /security-events.

Run npm run notification on port 3004. With notification.manage, POST /api/v1/broadcasts with title, body and recipientIds (up to 250 provisioned user IDs).
Recipients can POST /notifications/:id/read or POST /preferences with inAppEnabled. Delivery means a local inbox entry was created.
Announcements require audience ALL, title, category and expiryDate. External channels, retry workers and scheduling are not implemented.

Run npm run personnel on port 3006. Personnel reads require personnel.read, writes require personnel.write.
SUPER_ADMIN has both. Create with firstName, lastName, employeeNumber and serviceNumber. PUT updates selected fields.
Related records require personnelId except units and positions. Transfer and promotion records are historical entries and do not apply approvals or change the profile automatically.

## Adding a service

`services/manifest.json` (from NDDP-BACKEND) lists every service this repository runs. To add one:

1. Write `services/platform/src/<name>.ts` exporting a `Service`, using the port from
   `shared/service-registry.json`. Use the outbox in `src/outbox.ts` for audit and notifications.
2. Add the service to the manifest. Set `internal` if it needs INTERNAL_SERVICE_KEY, or
   `delivery` if it forwards outbox events to Authorization, Audit and Notification. List in
   `calls` any other service whose /internal routes it calls, such as `["inventory"]`; every
   launcher then sets `<PEER>_SERVICE_URL`.
3. Run `npm run services:sync`. It regenerates the marked parts of `compose.yaml` and
   `render.production.yaml`, `scripts/init-platform.sql` and the npm start script. The startup,
   integration and release scripts read the manifest directly. CI runs `npm run services:check`
   and fails if any of these files is out of date.
4. Add unit tests, checks in `scripts/integration-checks.mjs`, a section in this guide, and a
   Neon database in production. Existing local Compose volumes need `createdb nddtp_<name>`.

## Session checks

Set AUTH_SERVICE_URL to the private Auth API base, including /api/v1, on each platform service.
It defaults to http://127.0.0.1:3001/api/v1. Use protected transport between deployment hosts.
Each authenticated request verifies its JWT locally, then checks the current session with Auth.
Revoked, inactive, expired or unverified sessions receive HTTP 401. When Auth is unavailable,
the platform fails closed with HTTP 503. This adds an Auth request and database lookup per call.
Permission changes still require token rotation or session revocation.

Credential registration requires a signed-in SUPER_ADMIN. Provision the initial administrator
through a trusted database provisioning process. Development seeds are only for isolated local use.
The gateway strips the internal service key from incoming requests. Configure service-to-service
authorization and audit URLs directly, without routing them through the gateway.

## Leave

Run npm run leave on port 3008. Set INTERNAL_SERVICE_KEY for Leave and Notification
to match Authorization and Audit. Set AUTHORIZATION_SERVICE_URL, AUDIT_SERVICE_URL
and NOTIFICATION_SERVICE_URL for Leave. A background worker retries queued events
after delivery failures. Keep internal endpoints on the private network.

Configure annual allowances with POST /api/v1/leave-types (name, code, maxDays, paid)
and holidays with POST /api/v1/public-holidays (name, date). Production starts empty.
HR managers and super admins manage policy and review other users' requests.
Allowances apply per calendar year. Only Monday through Friday count, excluding
configured holidays at submission. Half days require a single working date.
Pending requests reserve days until approval, rejection or owner cancellation.
Approval consumes the reservation. Adjustments require a reason and a year.

## Calendar

Run `npm run calendar` on port 3023 with a dedicated database. Authenticated users
can list their own events at `GET /api/v1/events?page=1&limit=20` and retrieve one
at `GET /api/v1/events/:id`. POST to the collection or PATCH an event with
`title`, `startAt` and `endAt`. Use UTC timestamps like `2027-01-05T09:00:00.000Z`.
PATCH with `{"cancelled":true}` removes an event from the agenda and retains its
database record. Cancelled and other users' events return 404. Shared calendars,
invitations and room bookings remain outside this personal agenda.

## Training

Run `npm run training` on port 3011 with a dedicated database. Authenticated users list
active courses at `GET /api/v1/courses`, enrol with `POST /api/v1/enrollments` (`courseId`)
and see their own records at `GET /api/v1/enrollments/me`. Holders of training.manage
(HR managers and super admins) create courses with `code`, `title`, `capacity` and optional
`category`, `deliveryMode` (Classroom, Online, Blended or Field), `durationDays` and `description`.
They archive or reopen one with `PATCH /api/v1/courses/:id` and `status`, list everyone's
enrolments at `GET /api/v1/enrollments`, and see archived courses with `?status=ALL`.
`PATCH /api/v1/enrollments/:id/status` takes `WITHDRAWN` from the enrolled person, or
`COMPLETED` with an optional `score` (0–100) from a different manager. Only active enrolments
hold a seat, and seats are allocated one at a time per course. Production starts with no
courses. Sessions, attendance, certificates and approvals are not implemented.

Like Leave, Training needs INTERNAL_SERVICE_KEY plus AUTHORIZATION_SERVICE_URL,
AUDIT_SERVICE_URL and NOTIFICATION_SERVICE_URL. Every course and enrolment change is
written to an outbox in the same transaction and forwarded to Audit by a background worker,
which retries failed deliveries. Enrolment, completion and withdrawal also notify the enrolled
person in-app, and new enrolments notify everyone holding training.manage. A database created
by the first Training release gains the outbox table through a migration on startup.

## Performance

Run `npm run performance` on port 3012 with a dedicated database, INTERNAL_SERVICE_KEY and the
AUTHORIZATION_SERVICE_URL, AUDIT_SERVICE_URL and NOTIFICATION_SERVICE_URL used by Leave.
Every user manages their own objectives: `POST /api/v1/objectives` with `title`, `dueDate` and
optional `description`, then `PATCH /api/v1/objectives/:id` with `progress` (0–100, where 100
completes it) or `{"status":"CANCELLED"}`. `GET /api/v1/objectives/me` lists them.

Holders of performance.manage (HR managers and super admins) open review cycles with
`POST /api/v1/cycles` (`name`, `startDate`, `endDate`) and close or reopen them with
`PATCH /api/v1/cycles/:id` and `status`. Users submit one self-assessment per open cycle with
`POST /api/v1/reviews` (`cycleId`, `selfAssessment`, `selfRating` 1–5). Holders of
performance.review (HR managers, department managers and super admins) form a reviewer pool:
they see pending reviews from everyone except themselves at `GET /api/v1/reviews/pending`,
read an employee's objectives at `GET /api/v1/objectives?userId=`, and complete a review with
`PATCH /api/v1/reviews/:id` (`rating` 1–5 and `comments`). Nobody can review themselves, and a
completed review cannot change. Closing a cycle stops new submissions; pending reviews can still
be completed. `GET /api/v1/reviews` lists every review for performance.manage.

Cycle changes and review submissions and completions go to Audit through the outbox. The
employee is notified in-app when their review is submitted and completed, and the reviewer
pool is notified of new submissions. Notices carry only the review number, never the text.
There is no reporting line yet, so any reviewer can rate any employee. Organizational and
department goals, KPIs, feedback, recognition and development plans are not implemented.

## Recruitment

Run `npm run recruitment` on port 3007 with a dedicated database and the same internal key and
service URLs as Leave. Holders of recruitment.manage (HR managers, recruitment officers and super
admins) post vacancies with `POST /api/v1/vacancies` (`title`, `department`, `location`,
`closingDate` and optional `employmentType` of Permanent, Contract or Temporary, `positions` 1–100
and `description`), and close or reopen them with `PATCH /api/v1/vacancies/:id` and `status`.
Everyone sees vacancies still taking applications at `GET /api/v1/vacancies`; recruiters add
`?status=ALL`.

Employees apply with `POST /api/v1/applications` (`vacancyId`, optional `coverNote`) and follow
their applications at `GET /api/v1/applications/me`. Recruiters record external candidates on the
same endpoint by adding `candidateName`, `candidateEmail` and optional `candidatePhone`, and see
the pipeline at `GET /api/v1/applications` (filter by `vacancyId` and `stage`). A candidate email
can hold one active application per vacancy.

`PATCH /api/v1/applications/:id/stage` with `stage` and optional `note` moves an application one
step: APPLIED, SCREENING, INTERVIEW, OFFER, HIRED, or REJECTED from any open stage. Recruiters
cannot move their own applications. Internal applicants withdraw themselves with `WITHDRAWN`;
recruiters withdraw external candidates. Hiring stops at the vacancy's positions, and the hire that
fills the last position marks the vacancy FILLED, which closes it permanently. Every change is
kept in `GET /api/v1/applications/:id/history`; applicants see their own history without
recruiters' notes. Contact details are visible only to recruiters.

Vacancy and application events go to Audit through the outbox. Internal applicants are notified
in-app at each stage, and recruiters are notified of new applications. External candidates have
no account, so they receive nothing from the platform. Requisitions, interviews scheduling,
assessments, offers documents and onboarding are not implemented.

## Welfare

Run `npm run welfare` on port 3009 with a dedicated database and the same internal key and service
URLs as Leave. Amounts are whole Rwandan francs. Holders of welfare.manage (HR managers and super
admins) create programs with `POST /api/v1/programs` (`code`, `name`, `budget`, `maxAward` and
optional `category` of FINANCIAL, EMERGENCY, EDUCATION, HOUSING or HEALTH and `description`), and
change the budget or close and reopen a program with `PATCH /api/v1/programs/:id`. A budget can
never drop below the amount already approved. `GET /api/v1/programs` shows active programs and
award limits to everyone; managers also see budget, approved and remaining amounts, and add
`?status=ALL` for closed programs.

Employees request help with `POST /api/v1/requests` (`programId`, `amount` up to the program's
maximum, `reason` and optional `urgent`), hold one pending request per program, and cancel it while
pending. Managers see the queue at `GET /api/v1/requests/pending`, urgent requests first and
without their own, and everything at `GET /api/v1/requests`. `PATCH /api/v1/requests/:id/status`
takes APPROVED (optional smaller `approvedAmount`), REJECTED or, once approved, PAID, with optional
`comments`. Nobody decides or pays their own request, and approvals serialize on the program so
they can never exceed its budget.

Program changes and request events go to Audit through the outbox. Requesters are notified in-app
at each step and managers of new requests. The reason stays between the requester and welfare
managers; audit records and notices carry only the reference. Benefits enrolment, counselling,
family support, wellness programs, events and documents are not implemented.

## Inventory

Run `npm run inventory` on port 3014 with a dedicated database and the same internal key and
service URLs as Leave. Quantities are whole units. The STOREKEEPER role holds inventory.read and
inventory.manage; department managers hold inventory.read. Storekeepers manage warehouses
(`code`, `name`, `location`) and items (`code`, `name`, `unit`, optional `category` and
`reorderLevel`) with POST, and close, retire or reactivate them with PATCH and `status`. Everyone
can list active warehouses and items; storekeepers add `?status=ALL`.

`POST /api/v1/movements` records stock changes: RECEIPT (`toWarehouseId`), ISSUE
(`fromWarehouseId`), TRANSFER (both) with `quantity`, or ADJUSTMENT with `warehouseId`, a signed
`delta` and a required `note`. Stock never goes below zero: each movement locks the stock rows it
touches in a fixed order, so simultaneous movements neither overdraw nor deadlock. Retired items and
closed warehouses receive nothing new. `GET /api/v1/movements` (filter by `itemId`, `kind`,
`warehouseId`) and `GET /api/v1/stock-levels` (`?low=true` for items below their reorder level)
need inventory.read.

Employees request items with `POST /api/v1/requests` (`itemId`, `quantity`, `purpose`) and cancel
them while pending. Storekeepers see `GET /api/v1/requests/pending` without their own and
`PATCH /api/v1/requests/:id` with `status` FULFILLED and `warehouseId`, which issues the stock in the
same transaction, or REJECTED. Nobody handles their own request. Movements go to Audit; request
events notify the requester, and new requests notify storekeepers. The armory and munitions
screen is deliberately not connected: weapons need dual custody and serial accountability, which
this service does not provide. Batches, expiry, stock counts, suppliers and valuation are not
implemented.

## Fleet

Run `npm run fleet` on port 3017 with a dedicated database and the same internal key and service
URLs as Leave. The FLEET_MANAGER role holds fleet.manage. Fleet managers register vehicles with
`POST /api/v1/vehicles` (`fleetNumber`, `registration`, `type`, `make`, `model`, `year`, `seats`,
optional `odometer` in km) and retire or reactivate them with PATCH and `status`; a vehicle with
bookings cannot be retired.

Employees request a vehicle with `POST /api/v1/trips` (`destination`, `purpose`, `passengers`,
`startAt` and `endAt` as UTC timestamps, starting in the future and lasting at most 30 days) and
cancel before departure. Managers see `GET /api/v1/trips/pending` (soonest first, without their
own), find free vehicles with `GET /api/v1/vehicles/available?startAt=&endAt=&seats=`, and use
`PATCH /api/v1/trips/:id` with `status` APPROVED (`vehicleId`, `driver`), REJECTED, or, after the
trip, COMPLETED with `endOdometer`. Nobody handles their own trip.

`POST /api/v1/maintenance` (`vehicleId`, `kind` SERVICE, REPAIR or INSPECTION, `description`,
`startAt`, `endAt`) blocks the vehicle; PATCH completes it with an optional `cost` in francs or
cancels it. An approved trip or scheduled maintenance is only written while the vehicle row is
locked, so bookings of one vehicle never overlap. `POST /api/v1/fuel` (`vehicleId`, `litres`,
`cost`, `odometer`) logs refuelling. Odometer readings never run backwards. Trip events notify the
requester, and new requests notify fleet managers; vehicle, maintenance and fuel events go to Audit
only. Destination and purpose never leave the service. Drivers, licences, inspections, incidents,
GPS tracking and parking are not implemented.

## Procurement

Run `npm run procurement` on port 3016 with a dedicated database, the same internal key and service
URLs as Leave, and `INVENTORY_SERVICE_URL`. Amounts are whole Rwandan francs. Duties are separated:
nobody approves their own requisition, the buyer is neither its requester nor its approver, and
someone other than the buyer receives the goods.

1. Any employee submits a requisition with `POST /api/v1/requisitions`: an Inventory `itemId`
   (name and unit come from Inventory) or a `description` and optional `unit`, plus `quantity`,
   `estimatedPrice` per unit and `justification`. They may cancel it while pending.
2. A holder of procurement.approve (department managers) decides it at
   `PATCH /api/v1/requisitions/:id` from `GET /api/v1/requisitions/pending`.
3. A procurement officer (PROCUREMENT_OFFICER, procurement.manage), who neither requested nor
   approved it, issues one purchase order with `POST /api/v1/orders` (`requisitionId`,
   `supplierId`, `unitPrice`). Officers manage suppliers (`code`, `name`, `contact`) and cancel
   orders with nothing received, which returns the requisition to the approved list.
4. A storekeeper (procurement.receive) other than the buyer records deliveries with
   `POST /api/v1/orders/:id/receipts` (`quantity`, `warehouseId` for stock items, `note`), never
   more than is outstanding.

Delivered stock items reach Inventory through the outbox as receipt movements. Inventory accepts
them at `POST /internal/receipts` once per receipt, even if the outbox resends, and records them
even if the item or warehouse was retired or closed after the delivery was checked. Requisition and
order events notify the requester, and new requisitions notify approvers; justifications never
leave the service. Planning, tenders, bids, contracts and invoice matching are not implemented.

## Finance

Run `npm run finance` on port 3020 with a dedicated database, the same internal key and service
URLs as Leave, and `PROCUREMENT_SERVICE_URL`. Finance covers accounts payable; amounts are whole
Rwandan francs. FINANCE_OFFICER holds finance.manage and finance.pay; FINANCE_MANAGER holds
finance.manage and finance.approve.

`GET /api/v1/billable-orders` lists Procurement orders with delivered goods not yet invoiced.
`POST /api/v1/invoices` records a supplier invoice (`orderId`, `invoiceNumber`, `invoiceDate`,
`quantity`, `unitPrice`, `costCentreId`). Invoices for one order never cover more units than were delivered, and
a supplier's invoice number is recorded once. An invoice priced as on the order is MATCHED;
otherwise it is an EXCEPTION, listed first, and approving it requires `comments` explaining why.
`PATCH /api/v1/invoices/:id` takes APPROVED or REJECTED (finance.approve, from
`GET /api/v1/invoices/pending`), then PAID with a `paymentReference` (finance.pay, from
`GET /api/v1/invoices/payable`). Whoever records, approves and pays an invoice must be three
different people. `GET /api/v1/summary` totals invoices by status. Each step goes to Audit and
notifies the recorder; approvers hear of new invoices and payers of approved ones.

Every invoice is charged to a cost centre's budget for the fiscal year of its invoice date. Fiscal
years run 1 July to 30 June and are numbered by the year they start (2026 is 2026/27).
`POST /api/v1/cost-centres` (`code`, `name`) and `PATCH /api/v1/cost-centres/:id` (`name`,
`active`) need finance.approve; a closed cost centre takes no new invoices.
`PUT /api/v1/budgets` (`costCentreId`, `fiscalYear`, `amount`, finance.approve) sets a budget.
Invoices that are not rejected never add up to more than the budget: recording one reserves its
amount, rejecting it releases it, and a budget cannot be cut below what invoices already take.
`GET /api/v1/budgets?fiscalYear=` lists each cost centre's budget with what is reserved (recorded
or approved), spent (paid) and available. Invoices recorded before budgets existed are charged to
no cost centre. Commitments from approved requisitions, budget transfers, receivables and revenue
are not implemented.

## Visitor

Run `npm run visitor` on port 3021 with a dedicated database and the same internal key and service
URLs as Leave. SECURITY_OFFICER holds visitor.manage; every signed-in user can host visitors.

`GET /api/v1/sites` lists open sites; `POST /api/v1/sites` (`code`, `name`, `location`) and
`PATCH /api/v1/sites/:id` (`active`) need visitor.manage. `POST /api/v1/visits` requests a visit
(`siteId`, `visitorName`, `organisation`, `idType` NATIONAL_ID, PASSPORT or OTHER, `idNumber`,
`purpose`, `startAt`, `endAt`; at most seven days), and `GET /api/v1/visits/me` lists the host's
visits. `PATCH /api/v1/visits/:id` takes CANCELLED from the host, and APPROVED or REJECTED (from
`GET /api/v1/visits/pending`), CHECKED_IN with a `badge` (from `GET /api/v1/visits/arrivals`, up to an
hour before the start) and CHECKED_OUT (from `GET /api/v1/visits/on-site`) from security officers
other than the host. A badge is held by one visitor at a time per site.

`POST /api/v1/denied` (`idType`, `idNumber`, `name`, `reason`) puts a person on the denied list;
approval and check-in are refused for them, and the queues flag them. Hosts are not told. Another
officer must lift a denial with `PATCH /api/v1/denied/:id` (`active: false`). Identity numbers are
compared without spaces, in capitals. Audit records and notifications carry only visit references:
the host hears of each decision, arrival and departure, and officers hear of new requests.
`GET /api/v1/summary` counts who is on site, expected and awaiting approval at each site. Badge
printing, pre-registered frequent visitors, escorts and vehicle passes are not implemented.
