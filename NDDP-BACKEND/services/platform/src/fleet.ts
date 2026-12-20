import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  NotFoundException,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { randomUUID } from 'node:crypto';
import {
  Access,
  Identity,
  IdentityInfo,
  Service,
  start,
  pagination,
  envelope,
} from './platform.js';
import { enqueue, outboxTable, startOutbox } from './outbox.js';

type Input = Record<string, unknown>;
type QueryParams = Record<string, string>;
const events = 'fleet_events';
const maintenanceKinds = ['SERVICE', 'REPAIR', 'INSPECTION'];
// A vehicle is busy while it has an approved trip or scheduled maintenance. Both are only written
// while the vehicle row is locked, so two bookings of one vehicle can never overlap.
const schema = `
CREATE TABLE fleet_vehicles(
 id text PRIMARY KEY,"fleetNumber" text UNIQUE NOT NULL,registration text UNIQUE NOT NULL,type text NOT NULL,
 make text NOT NULL,model text NOT NULL,year integer NOT NULL,seats integer NOT NULL CHECK (seats>0),
 odometer integer NOT NULL DEFAULT 0 CHECK (odometer>=0),
 status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','RETIRED')),"createdAt" timestamptz NOT NULL DEFAULT now());
CREATE TABLE fleet_trips(
 id text PRIMARY KEY,reference text UNIQUE NOT NULL,"userId" text NOT NULL,"userName" text NOT NULL,
 purpose text NOT NULL,destination text NOT NULL,passengers integer NOT NULL CHECK (passengers>0),
 "startAt" timestamptz NOT NULL,"endAt" timestamptz NOT NULL,
 status text NOT NULL CHECK (status IN ('PENDING','APPROVED','REJECTED','CANCELLED','COMPLETED')),
 "vehicleId" text REFERENCES fleet_vehicles(id),driver text,"decidedBy" text,comments text,"decidedAt" timestamptz,
 "startOdometer" integer,"endOdometer" integer,"submittedAt" timestamptz NOT NULL DEFAULT now(),
 CHECK ("endAt">"startAt"),CHECK (status NOT IN ('APPROVED','COMPLETED') OR "vehicleId" IS NOT NULL));
CREATE INDEX fleet_trip_owner ON fleet_trips("userId","submittedAt");
CREATE INDEX fleet_trip_vehicle ON fleet_trips("vehicleId","startAt") WHERE status='APPROVED';
CREATE INDEX fleet_trip_queue ON fleet_trips(status,"startAt");
CREATE TABLE fleet_maintenance(
 id text PRIMARY KEY,reference text UNIQUE NOT NULL,"vehicleId" text NOT NULL REFERENCES fleet_vehicles(id),
 kind text NOT NULL CHECK (kind IN ('SERVICE','REPAIR','INSPECTION')),description text NOT NULL,
 "startAt" timestamptz NOT NULL,"endAt" timestamptz NOT NULL,
 status text NOT NULL DEFAULT 'SCHEDULED' CHECK (status IN ('SCHEDULED','COMPLETED','CANCELLED')),
 cost bigint CHECK (cost>=0),"createdBy" text NOT NULL,"createdAt" timestamptz NOT NULL DEFAULT now(),
 CHECK ("endAt">"startAt"));
CREATE INDEX fleet_maintenance_vehicle ON fleet_maintenance("vehicleId","startAt") WHERE status='SCHEDULED';
CREATE TABLE fleet_fuel(
 sequence bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,id text UNIQUE NOT NULL,
 "vehicleId" text NOT NULL REFERENCES fleet_vehicles(id),litres numeric(8,2) NOT NULL CHECK (litres>0),
 cost bigint NOT NULL CHECK (cost>=0),odometer integer NOT NULL CHECK (odometer>=0),
 "actorName" text NOT NULL,at timestamptz NOT NULL DEFAULT now());
CREATE INDEX fleet_fuel_vehicle ON fleet_fuel("vehicleId",sequence);
${outboxTable(events)}
`;
function text(value: unknown, max = 200) {
  if (typeof value !== 'string' || !value.trim() || value.length > max)
    throw new BadRequestException('Invalid or missing text field');
  return value.trim();
}
function whole(value: unknown, message: string, min = 0, max = 10_000_000) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max)
    throw new BadRequestException(message);
  return value;
}
function instant(value: unknown) {
  if (
    typeof value !== 'string' ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) ||
    !Number.isFinite(Date.parse(value)) ||
    new Date(value).toISOString() !== value
  )
    throw new BadRequestException('Expected a UTC timestamp');
  return value;
}
// A period starts in the future and lasts at most 30 days.
function period(body: Input) {
  const startAt = instant(body?.startAt),
    endAt = instant(body?.endAt);
  const from = Date.parse(startAt),
    to = Date.parse(endAt);
  if (to <= from) throw new BadRequestException('End must be after start');
  if (to - from > 30 * 86_400_000) throw new BadRequestException('Periods last at most 30 days');
  if (from <= Date.now()) throw new BadRequestException('Start must be in the future');
  return { startAt, endAt };
}
function record(tx: EntityManager, action: string, actor: string, ref: string, owner?: string) {
  return enqueue(tx, events, { action, actor, reference: ref, owner });
}
// Locks the vehicle, then reports the first booking that overlaps the period, if any.
async function clash(tx: EntityManager, vehicle: string, startAt: string, endAt: string) {
  const [car] = await tx.query('SELECT * FROM fleet_vehicles WHERE id=$1 FOR UPDATE', [vehicle]);
  if (!car) throw new NotFoundException('Vehicle not found');
  if (car.status !== 'ACTIVE') throw new ConflictException('Vehicle is retired');
  const [busy] = await tx.query(
    `SELECT reference FROM fleet_trips WHERE "vehicleId"=$1 AND status='APPROVED' AND "startAt"<$3 AND "endAt">$2
 UNION ALL SELECT reference FROM fleet_maintenance WHERE "vehicleId"=$1 AND status='SCHEDULED' AND "startAt"<$3 AND "endAt">$2
 LIMIT 1`,
    [vehicle, startAt, endAt],
  );
  if (busy) throw new ConflictException('Vehicle is booked for ' + busy.reference + ' then');
  return car;
}
const trips = `SELECT t.*,v."fleetNumber",v.registration FROM fleet_trips t LEFT JOIN fleet_vehicles v ON v.id=t."vehicleId"`;
const services = `SELECT m.*,v."fleetNumber",v.registration FROM fleet_maintenance m JOIN fleet_vehicles v ON v.id=m."vehicleId"`;
@Controller()
class Fleet {
  constructor(private db: DataSource) {}
  @Get('vehicles') @Access('fleet.manage') vehicles(@Query('status') status?: string) {
    return this.db.query(
      'SELECT * FROM fleet_vehicles' +
        (status === 'ALL' ? '' : " WHERE status='ACTIVE'") +
        ' ORDER BY "fleetNumber"',
    );
  }
  // Vehicles with enough seats and no booking in the period, for the approval form.
  @Get('vehicles/available') @Access('fleet.manage') available(@Query() q: QueryParams) {
    const startAt = instant(q.startAt),
      endAt = instant(q.endAt);
    const seats = q.seats ? Number(q.seats) : 1;
    if (!Number.isInteger(seats) || seats < 1) throw new BadRequestException('Invalid seats');
    return this.db.query(
      `SELECT * FROM fleet_vehicles v WHERE status='ACTIVE' AND seats>=$3
 AND NOT EXISTS (SELECT 1 FROM fleet_trips t WHERE t."vehicleId"=v.id AND t.status='APPROVED' AND t."startAt"<$2 AND t."endAt">$1)
 AND NOT EXISTS (SELECT 1 FROM fleet_maintenance m WHERE m."vehicleId"=v.id AND m.status='SCHEDULED' AND m."startAt"<$2 AND m."endAt">$1)
 ORDER BY seats,"fleetNumber"`,
      [startAt, endAt, seats],
    );
  }
  @Post('vehicles') @Access('fleet.manage') async createVehicle(@Body() body: Input) {
    const year = whole(body?.year, 'Invalid year', 1950, new Date().getFullYear() + 1);
    const [car] = await this.db.query(
      `INSERT INTO fleet_vehicles(id,"fleetNumber",registration,type,make,model,year,seats,odometer)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING RETURNING *`,
      [
        randomUUID(),
        text(body.fleetNumber, 32).toUpperCase(),
        text(body.registration, 32).toUpperCase(),
        text(body.type, 60),
        text(body.make, 60),
        text(body.model, 60),
        year,
        whole(body.seats, 'Seats must be between 1 and 100', 1, 100),
        whole(body.odometer ?? 0, 'Invalid odometer'),
      ],
    );
    if (!car) throw new ConflictException('Fleet number or registration already exists');
    return car;
  }
  @Patch('vehicles/:id') @Access('fleet.manage') editVehicle(
    @Identity() actor: IdentityInfo,
    @Param('id') id: string,
    @Body() body: Input,
  ) {
    if (body?.status !== 'ACTIVE' && body?.status !== 'RETIRED')
      throw new BadRequestException('Set status to ACTIVE or RETIRED');
    return this.db.transaction(async (tx) => {
      const [car] = await tx.query('SELECT * FROM fleet_vehicles WHERE id=$1 FOR UPDATE', [id]);
      if (!car) throw new NotFoundException();
      if (body.status === 'RETIRED') {
        const [busy] = await tx.query(
          `SELECT reference FROM fleet_trips WHERE "vehicleId"=$1 AND status='APPROVED'
 UNION ALL SELECT reference FROM fleet_maintenance WHERE "vehicleId"=$1 AND status='SCHEDULED' LIMIT 1`,
          [id],
        );
        if (busy) throw new ConflictException('Vehicle is still booked for ' + busy.reference);
      }
      const [rows] = await tx.query('UPDATE fleet_vehicles SET status=$2 WHERE id=$1 RETURNING *', [
        id,
        body.status,
      ]);
      await record(tx, 'vehicle_' + String(body.status).toLowerCase(), actor.id, car.fleetNumber);
      return rows[0];
    });
  }
  @Get('trips/me') @Access('self') mine(@Identity() person: IdentityInfo, @Query() q: QueryParams) {
    return this.list(q, person.id);
  }
  @Get('trips/pending') @Access('fleet.manage') pending(
    @Identity() person: IdentityInfo,
    @Query() q: QueryParams,
  ) {
    return this.list({ ...q, status: 'PENDING' }, undefined, person.id);
  }
  @Get('trips') @Access('fleet.manage') all(@Query() q: QueryParams) {
    return this.list(q);
  }
  private async list(q: QueryParams, user?: string, exclude?: string) {
    const paging = pagination(q);
    const where =
      ' WHERE ($1::text IS NULL OR t."userId"=$1) AND ($2::text IS NULL OR t.status=$2) AND ($3::text IS NULL OR t."userId"<>$3)';
    const args = [user ?? null, q.status || null, exclude ?? null];
    const [{ total }] = await this.db.query(
      'SELECT count(*) AS total FROM fleet_trips t' + where,
      args,
    );
    // Requesters see their latest first; the queues show the soonest trips first.
    const order = user ? ' ORDER BY t."submittedAt" DESC,t.id' : ' ORDER BY t."startAt",t.id';
    const rows = await this.db.query(trips + where + order + ' LIMIT $4 OFFSET $5', [
      ...args,
      paging.limit,
      paging.offset,
    ]);
    return envelope(rows, Number(total), paging);
  }
  @Post('trips') @Access('self') request(@Identity() person: IdentityInfo, @Body() body: Input) {
    const { startAt, endAt } = period(body);
    const values = [
      text(body.purpose, 1000),
      text(body.destination, 200),
      whole(body.passengers ?? 1, 'Passengers must be between 1 and 100', 1, 100),
    ];
    return this.db.transaction(async (tx) => {
      const id = randomUUID(),
        ref = 'TR-' + id.slice(0, 13).toUpperCase();
      await tx.query(
        `INSERT INTO fleet_trips(id,reference,"userId","userName",purpose,destination,passengers,"startAt","endAt",status)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'PENDING')`,
        [id, ref, person.id, person.email, ...values, startAt, endAt],
      );
      await record(tx, 'trip_submitted', person.id, ref, person.id);
      return (await tx.query(trips + ' WHERE t.id=$1', [id]))[0];
    });
  }
  @Patch('trips/:id') @Access('self') decide(
    @Identity() actor: IdentityInfo,
    @Param('id') id: string,
    @Body() body: Input,
  ) {
    const status = body?.status;
    if (!['APPROVED', 'REJECTED', 'CANCELLED', 'COMPLETED'].includes(status as string))
      throw new BadRequestException('Invalid status');
    const comments = body.comments ? text(body.comments, 1000) : null;
    const vehicle = status === 'APPROVED' ? text(body.vehicleId) : null;
    const driver = status === 'APPROVED' ? text(body.driver, 120) : null;
    const reading =
      status === 'COMPLETED' ? whole(body.endOdometer, 'Enter the odometer reading') : null;
    return this.db.transaction(async (tx) => {
      const [trip] = await tx.query('SELECT * FROM fleet_trips WHERE id=$1 FOR UPDATE', [id]);
      const owner = !!trip && trip.userId === actor.id;
      if (!trip || (!owner && !actor.can('fleet.manage'))) throw new NotFoundException();
      if (status === 'CANCELLED' ? !owner : owner)
        throw new ForbiddenException(
          status === 'CANCELLED' ? undefined : 'Another fleet manager must handle your trip',
        );
      const allowed =
        status === 'COMPLETED'
          ? ['APPROVED']
          : status === 'CANCELLED'
            ? ['PENDING', 'APPROVED']
            : ['PENDING'];
      if (!allowed.includes(trip.status))
        throw new ConflictException('Trip is ' + trip.status.toLowerCase());
      if (status === 'CANCELLED' && new Date(trip.startAt).getTime() <= Date.now())
        throw new ConflictException('The trip has already started');
      if (status === 'APPROVED') {
        const car = await clash(
          tx,
          vehicle!,
          new Date(trip.startAt).toISOString(),
          new Date(trip.endAt).toISOString(),
        );
        if (car.seats < trip.passengers)
          throw new ConflictException('Vehicle seats only ' + car.seats);
        await tx.query(
          'UPDATE fleet_trips SET "vehicleId"=$2,driver=$3,"startOdometer"=$4 WHERE id=$1',
          [id, vehicle, driver, car.odometer],
        );
      }
      if (status === 'COMPLETED') {
        const [car] = await tx.query('SELECT * FROM fleet_vehicles WHERE id=$1 FOR UPDATE', [
          trip.vehicleId,
        ]);
        if (reading! < car.odometer)
          throw new ConflictException('Odometer already reads ' + car.odometer);
        await tx.query('UPDATE fleet_vehicles SET odometer=$2 WHERE id=$1', [car.id, reading]);
        await tx.query('UPDATE fleet_trips SET "startOdometer"=$2,"endOdometer"=$3 WHERE id=$1', [
          id,
          car.odometer,
          reading,
        ]);
      }
      await tx.query(
        `UPDATE fleet_trips SET status=$2,"decidedBy"=coalesce($3,"decidedBy"),comments=coalesce($4,comments),
 "decidedAt"=CASE WHEN $2 IN ('APPROVED','REJECTED') THEN now() ELSE "decidedAt" END WHERE id=$1`,
        [id, status, status === 'CANCELLED' ? null : actor.email, comments],
      );
      await record(
        tx,
        'trip_' + String(status).toLowerCase(),
        actor.id,
        trip.reference,
        trip.userId,
      );
      return (await tx.query(trips + ' WHERE t.id=$1', [id]))[0];
    });
  }
  @Get('maintenance') @Access('fleet.manage') async maintenance(@Query() q: QueryParams) {
    const paging = pagination(q);
    const where =
      ' WHERE ($1::text IS NULL OR m.status=$1) AND ($2::text IS NULL OR m."vehicleId"=$2)';
    const args = [q.status || null, q.vehicleId || null];
    const [{ total }] = await this.db.query(
      'SELECT count(*) AS total FROM fleet_maintenance m' + where,
      args,
    );
    const rows = await this.db.query(
      services + where + ' ORDER BY m."startAt" DESC,m.id LIMIT $3 OFFSET $4',
      [...args, paging.limit, paging.offset],
    );
    return envelope(rows, Number(total), paging);
  }
  @Post('maintenance') @Access('fleet.manage') schedule(
    @Identity() actor: IdentityInfo,
    @Body() body: Input,
  ) {
    const { startAt, endAt } = period(body);
    const kind = body.kind;
    if (typeof kind !== 'string' || !maintenanceKinds.includes(kind))
      throw new BadRequestException('Invalid maintenance kind');
    const vehicle = text(body.vehicleId),
      description = text(body.description, 1000);
    return this.db.transaction(async (tx) => {
      await clash(tx, vehicle, startAt, endAt);
      const id = randomUUID(),
        ref = 'MT-' + id.slice(0, 13).toUpperCase();
      await tx.query(
        `INSERT INTO fleet_maintenance(id,reference,"vehicleId",kind,description,"startAt","endAt","createdBy")
 VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
        [id, ref, vehicle, kind, description, startAt, endAt, actor.email],
      );
      await record(tx, 'maintenance_scheduled', actor.id, ref);
      return (await tx.query(services + ' WHERE m.id=$1', [id]))[0];
    });
  }
  @Patch('maintenance/:id') @Access('fleet.manage') closeMaintenance(
    @Identity() actor: IdentityInfo,
    @Param('id') id: string,
    @Body() body: Input,
  ) {
    const status = body?.status;
    if (status !== 'COMPLETED' && status !== 'CANCELLED')
      throw new BadRequestException('Set status to COMPLETED or CANCELLED');
    const cost =
      status === 'COMPLETED' && body.cost !== undefined
        ? whole(body.cost, 'Cost must be whole francs', 0, 1_000_000_000)
        : null;
    return this.db.transaction(async (tx) => {
      const [rows] = await tx.query(
        `UPDATE fleet_maintenance SET status=$2,cost=$3 WHERE id=$1 AND status='SCHEDULED' RETURNING reference`,
        [id, status, cost],
      );
      if (!rows.length) {
        const [found] = await tx.query('SELECT status FROM fleet_maintenance WHERE id=$1', [id]);
        if (!found) throw new NotFoundException();
        throw new ConflictException('Maintenance is ' + found.status.toLowerCase());
      }
      await record(tx, 'maintenance_' + status.toLowerCase(), actor.id, rows[0].reference);
      return (await tx.query(services + ' WHERE m.id=$1', [id]))[0];
    });
  }
  @Get('fuel') @Access('fleet.manage') async fuel(@Query() q: QueryParams) {
    const paging = pagination(q);
    const where = ' WHERE ($1::text IS NULL OR f."vehicleId"=$1)';
    const [{ total }] = await this.db.query('SELECT count(*) AS total FROM fleet_fuel f' + where, [
      q.vehicleId || null,
    ]);
    const rows = await this.db.query(
      `SELECT f.id,f."vehicleId",v."fleetNumber",v.registration,f.litres::float AS litres,f.cost::float AS cost,
 f.odometer,f."actorName",f.at FROM fleet_fuel f JOIN fleet_vehicles v ON v.id=f."vehicleId"` +
        where +
        ' ORDER BY f.sequence DESC LIMIT $2 OFFSET $3',
      [q.vehicleId || null, paging.limit, paging.offset],
    );
    return envelope(rows, Number(total), paging);
  }
  @Post('fuel') @Access('fleet.manage') refuel(
    @Identity() actor: IdentityInfo,
    @Body() body: Input,
  ) {
    const litres = body?.litres;
    if (
      typeof litres !== 'number' ||
      !(litres > 0) ||
      litres > 1000 ||
      Math.round(litres * 100) !== litres * 100
    )
      throw new BadRequestException('Litres must be up to 1000 with at most two decimals');
    const vehicle = text(body.vehicleId),
      cost = whole(body.cost, 'Cost must be whole francs', 0, 100_000_000),
      odometer = whole(body.odometer, 'Enter the odometer reading');
    return this.db.transaction(async (tx) => {
      const [car] = await tx.query('SELECT * FROM fleet_vehicles WHERE id=$1 FOR UPDATE', [
        vehicle,
      ]);
      if (!car) throw new NotFoundException('Vehicle not found');
      if (odometer < car.odometer)
        throw new ConflictException('Odometer already reads ' + car.odometer);
      const id = randomUUID();
      await tx.query(
        'INSERT INTO fleet_fuel(id,"vehicleId",litres,cost,odometer,"actorName") VALUES($1,$2,$3,$4,$5,$6)',
        [id, vehicle, litres, cost, odometer, actor.email],
      );
      await tx.query('UPDATE fleet_vehicles SET odometer=$2 WHERE id=$1', [vehicle, odometer]);
      await record(tx, 'fuel_logged', actor.id, car.fleetNumber);
      return { id, vehicleId: vehicle, litres, cost, odometer };
    });
  }
}
export const fleet: Service = {
  name: 'fleet',
  port: 3017,
  controller: Fleet,
  schema,
  internal: true,
  tables: ['fleet_vehicles', 'fleet_trips', 'fleet_maintenance', 'fleet_fuel', events],
  worker: (db) =>
    startOutbox(db, {
      table: events,
      source: 'fleet',
      notify: 'fleet-events',
      title: (event) => 'Trip request ' + event.reference + ' ' + event.action.replace('trip_', ''),
      reviewers: (event) => (event.action === 'trip_submitted' ? 'fleet-managers' : undefined),
    }),
  async seed(db) {
    await db.query(
      `INSERT INTO fleet_vehicles(id,"fleetNumber",registration,type,make,model,year,seats,odometer)
 VALUES ('fv1','FL-001','RDF001A','Pickup','Toyota','Hilux',2022,5,42000) ON CONFLICT DO NOTHING`,
    );
  },
};
if (import.meta.main) await start(fleet);
