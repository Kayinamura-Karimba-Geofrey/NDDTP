import { useState, type FormEvent } from 'react';
import { NavLink } from 'react-router-dom';
import { Button, Input } from '@/components/ui';
import { PageHeader } from '@/components/shared/PageHeader';
import { useAppSelector } from '@/store';
import { useLiveListQuery, useSaveLiveRecordMutation, type Row } from './api';
import { LazyDetails } from './LazyDetails';

const labels: Record<string, string> = {
  dashboard: 'My trips',
  'trip-requests': 'Trip requests',
  approvals: 'Trip approvals',
  scheduling: 'Scheduled trips',
  registry: 'Vehicles',
  maintenance: 'Maintenance',
  fuel: 'Fuel',
};
const selectStyle = 'block w-full rounded-md border bg-background p-2';
const card = 'space-y-2 rounded-xl border bg-card p-5';
const form = 'grid max-w-xl gap-4 rounded-xl border bg-card p-5';
const when = (value: unknown) => new Date(String(value)).toLocaleString();
const span = (r: Row) => when(r.startAt) + ' – ' + when(r.endAt);
const vehicleName = (v: Row) => `${String(v.fleetNumber)} · ${String(v.registration)}`;
function errorText(error: unknown) {
  const data = (error as { data?: { message?: unknown } })?.data;
  return typeof data?.message === 'string'
    ? data.message
    : 'Could not save. Refresh and try again.';
}
// Converts datetime-local fields to the UTC timestamps the service expects.
function timestamps(body: Record<string, unknown>) {
  for (const key of ['startAt', 'endAt'])
    if (typeof body[key] === 'string' && body[key])
      body[key] = new Date(body[key] as string).toISOString();
}
type Send = (
  path: string,
  body: Record<string, unknown>,
  method: 'POST' | 'PATCH',
) => Promise<boolean>;
function Decision({ trip, send, busy }: { trip: Row; send: Send; busy: boolean }) {
  const free = useLiveListQuery(
    {
      service: 'fleet',
      path:
        '/vehicles/available?startAt=' +
        encodeURIComponent(String(trip.startAt)) +
        '&endAt=' +
        encodeURIComponent(String(trip.endAt)) +
        '&seats=' +
        String(trip.passengers),
    },
    { refetchOnMountOrArgChange: true },
  );
  return (
    <form
      className="grid max-w-xl gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        const data: Record<string, unknown> = Object.fromEntries(new FormData(event.currentTarget));
        for (const key of Object.keys(data)) if (data[key] === '') delete data[key];
        if (data.status === 'REJECTED') {
          delete data.vehicleId;
          delete data.driver;
        }
        void send('/trips/' + encodeURIComponent(trip.id), data, 'PATCH');
      }}
    >
      <select required name="status" aria-label="Decision" className={selectStyle} defaultValue="">
        <option value="">Choose decision</option>
        <option value="APPROVED">Approve</option>
        <option value="REJECTED">Reject</option>
      </select>
      <label>
        Vehicle
        <select name="vehicleId" className={selectStyle}>
          {free.currentData?.data.map((v) => (
            <option key={v.id} value={v.id}>
              {vehicleName(v)} · {String(v.seats)} seats
            </option>
          ))}
        </select>
      </label>
      {free.currentData && !free.currentData.data.length && <p>No vehicle is free then.</p>}
      <Input aria-label="Driver" name="driver" maxLength={120} placeholder="Driver" />
      <Input aria-label="Comments" name="comments" maxLength={1000} placeholder="Comments" />
      <Button type="submit" disabled={busy}>
        Confirm decision
      </Button>
    </form>
  );
}
export default function LiveFleet({ view }: { view: string }) {
  const user = useAppSelector((s) => s.auth.user);
  const manage =
    !!user?.roles.includes('SUPER_ADMIN') ||
    !!user?.permissions.some((p) => p === '*' || p === 'fleet.manage');
  const links = [
    'dashboard',
    ...(manage ? ['approvals', 'scheduling', 'registry', 'maintenance', 'fuel'] : []),
  ];
  const personal = view === 'dashboard' || (view === 'trip-requests' && !manage);
  const enabled = personal || links.includes(view) || view === 'trip-requests';
  const [page, setPage] = useState(1);
  const [status, setStatus] = useState('');
  const [message, setMessage] = useState('');
  const [save, state] = useSaveLiveRecordMutation();
  const options = { refetchOnMountOrArgChange: true };
  const tripPath = personal
    ? '/trips/me?page=' + page
    : view === 'approvals'
      ? '/trips/pending?page=' + page
      : view === 'scheduling'
        ? '/trips?status=APPROVED&page=' + page
        : '/trips?page=' + page + (status ? '&status=' + status : '');
  const tripsShown = personal || ['approvals', 'scheduling', 'trip-requests'].includes(view);
  const trips = useLiveListQuery(
    { service: 'fleet', path: tripPath },
    { ...options, skip: !enabled || !tripsShown },
  );
  const vehicles = useLiveListQuery(
    { service: 'fleet', path: '/vehicles' + (view === 'registry' ? '?status=ALL' : '') },
    { ...options, skip: !enabled || !['registry', 'maintenance', 'fuel'].includes(view) },
  );
  const services = useLiveListQuery(
    { service: 'fleet', path: '/maintenance?page=' + page },
    { ...options, skip: !enabled || view !== 'maintenance' },
  );
  const fuel = useLiveListQuery(
    { service: 'fleet', path: '/fuel?page=' + page },
    { ...options, skip: !enabled || view !== 'fuel' },
  );
  const queries = [trips, vehicles, services, fuel];
  const paged = view === 'maintenance' ? services : view === 'fuel' ? fuel : trips;
  const send: Send = async (path, body, method) => {
    setMessage('');
    const result = await save({ service: 'fleet', path, method, body });
    setMessage(result.error ? errorText(result.error) : 'Saved');
    return !result.error;
  };
  function submitter(path: string, numbers: string[] = []) {
    return async (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      const target = event.currentTarget;
      const body: Record<string, unknown> = Object.fromEntries(new FormData(target));
      for (const key of Object.keys(body)) if (body[key] === '') delete body[key];
      for (const key of numbers) if (key in body) body[key] = Number(body[key]);
      timestamps(body);
      if (await send(path, body, 'POST')) target.reset();
    };
  }
  const cars = vehicles.currentData?.data ?? [];
  const activeCars = cars.filter((v) => v.status === 'ACTIVE');
  return (
    <div className="space-y-5">
      <PageHeader
        breadcrumbs={[{ label: 'Dashboard', path: '/dashboard' }, { label: 'Fleet' }]}
        title={labels[view] || 'Fleet'}
      />
      <nav className="flex flex-wrap gap-2">
        {links.map((key) => (
          <NavLink
            key={key}
            to={'/fleet/' + key}
            className={
              key === view
                ? 'rounded-md bg-primary px-3 py-2 text-primary-foreground'
                : 'rounded-md bg-muted px-3 py-2'
            }
          >
            {labels[key]}
          </NavLink>
        ))}
      </nav>
      {!enabled && <p>This view is unavailable for your account or service configuration.</p>}
      {queries.some((q) => q.isError) && (
        <p role="alert">Unable to load fleet records. Refresh to retry.</p>
      )}
      {queries.some((q) => q.isFetching) && <p role="status">Loading…</p>}
      {message && <p role="status">{message}</p>}

      {enabled && personal && (
        <form className={form} onSubmit={submitter('/trips', ['passengers'])}>
          <strong>Request a vehicle</strong>
          <label>
            Destination
            <Input required name="destination" maxLength={200} />
          </label>
          <label>
            Purpose
            <Input required name="purpose" maxLength={1000} />
          </label>
          <label>
            Passengers
            <Input required type="number" name="passengers" min="1" max="100" defaultValue="1" />
          </label>
          <label>
            Departure
            <Input required type="datetime-local" name="startAt" />
          </label>
          <label>
            Return
            <Input required type="datetime-local" name="endAt" />
          </label>
          <Button type="submit" disabled={state.isLoading}>
            Submit trip request
          </Button>
        </form>
      )}
      {enabled && view === 'trip-requests' && manage && (
        <label>
          Status
          <select
            className={selectStyle}
            value={status}
            onChange={(e) => {
              setStatus(e.target.value);
              setPage(1);
            }}
          >
            <option value="">All</option>
            {['PENDING', 'APPROVED', 'COMPLETED', 'REJECTED', 'CANCELLED'].map((s) => (
              <option key={s}>{s}</option>
            ))}
          </select>
        </label>
      )}
      {enabled && tripsShown && trips.currentData && (
        <section className="space-y-3">
          {!trips.currentData.data.length && <p>No trips.</p>}
          {trips.currentData.data.map((r) => (
            <article className={card} key={r.id}>
              <strong className="break-words">
                {String(r.reference)} · {String(r.destination)}
                {!personal && ' · ' + String(r.userName)}
              </strong>
              <p>
                {String(r.status)} · {span(r)} · {String(r.passengers)} passengers
              </p>
              {r.fleetNumber ? (
                <p>
                  Vehicle {String(r.fleetNumber)} · {String(r.registration)} · driver{' '}
                  {String(r.driver)}
                </p>
              ) : null}
              {r.endOdometer != null && (
                <p>
                  Odometer {String(r.startOdometer)} → {String(r.endOdometer)} km
                </p>
              )}
              <p className="break-words">{String(r.purpose)}</p>
              {r.comments ? <p className="break-words">Comments: {String(r.comments)}</p> : null}
              {personal &&
                (r.status === 'PENDING' || r.status === 'APPROVED') &&
                new Date(String(r.startAt)).getTime() > Date.now() && (
                  <Button
                    variant="outline"
                    disabled={state.isLoading}
                    onClick={() => {
                      if (window.confirm('Cancel this trip?'))
                        void send(
                          '/trips/' + encodeURIComponent(r.id),
                          { status: 'CANCELLED' },
                          'PATCH',
                        );
                    }}
                  >
                    Cancel trip
                  </Button>
                )}
              {view === 'approvals' && (
                <LazyDetails summary="Decide">
                  <Decision trip={r} send={send} busy={state.isLoading} />
                </LazyDetails>
              )}
              {view === 'scheduling' && r.status === 'APPROVED' && (
                <form
                  className="flex flex-wrap gap-2"
                  onSubmit={(event) => {
                    event.preventDefault();
                    const reading = Number(new FormData(event.currentTarget).get('endOdometer'));
                    void send(
                      '/trips/' + encodeURIComponent(r.id),
                      { status: 'COMPLETED', endOdometer: reading },
                      'PATCH',
                    );
                  }}
                >
                  <Input
                    required
                    aria-label="Odometer at return"
                    type="number"
                    name="endOdometer"
                    min={String(r.startOdometer ?? 0)}
                    step="1"
                    placeholder="Odometer at return"
                  />
                  <Button type="submit" disabled={state.isLoading}>
                    Record return
                  </Button>
                </form>
              )}
            </article>
          ))}
        </section>
      )}

      {enabled && view === 'registry' && (
        <>
          <form className={form} onSubmit={submitter('/vehicles', ['year', 'seats', 'odometer'])}>
            <label>
              Fleet number
              <Input required name="fleetNumber" maxLength={32} />
            </label>
            <label>
              Registration
              <Input required name="registration" maxLength={32} />
            </label>
            <label>
              Type
              <Input required name="type" maxLength={60} placeholder="Pickup, bus, sedan" />
            </label>
            <label>
              Make
              <Input required name="make" maxLength={60} />
            </label>
            <label>
              Model
              <Input required name="model" maxLength={60} />
            </label>
            <label>
              Year
              <Input required type="number" name="year" min="1950" step="1" />
            </label>
            <label>
              Seats
              <Input required type="number" name="seats" min="1" max="100" step="1" />
            </label>
            <label>
              Odometer (km)
              <Input type="number" name="odometer" min="0" step="1" defaultValue="0" />
            </label>
            <Button type="submit" disabled={state.isLoading}>
              Add vehicle
            </Button>
          </form>
          {cars.map((v) => (
            <article className={card} key={v.id}>
              <strong>{vehicleName(v)}</strong>
              <p>
                {String(v.make)} {String(v.model)} {String(v.year)} · {String(v.type)} ·{' '}
                {String(v.seats)} seats · {String(v.odometer)} km · {String(v.status)}
              </p>
              <Button
                variant="outline"
                disabled={state.isLoading}
                onClick={() =>
                  void send(
                    '/vehicles/' + encodeURIComponent(v.id),
                    { status: v.status === 'ACTIVE' ? 'RETIRED' : 'ACTIVE' },
                    'PATCH',
                  )
                }
              >
                {v.status === 'ACTIVE' ? 'Retire vehicle' : 'Reactivate'}
              </Button>
            </article>
          ))}
        </>
      )}

      {enabled && view === 'maintenance' && (
        <>
          <form className={form} onSubmit={submitter('/maintenance')}>
            <label>
              Vehicle
              <select required name="vehicleId" className={selectStyle}>
                {activeCars.map((v) => (
                  <option key={v.id} value={v.id}>
                    {vehicleName(v)}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Kind
              <select name="kind" className={selectStyle}>
                <option>SERVICE</option>
                <option>REPAIR</option>
                <option>INSPECTION</option>
              </select>
            </label>
            <label>
              Description
              <Input required name="description" maxLength={1000} />
            </label>
            <label>
              From
              <Input required type="datetime-local" name="startAt" />
            </label>
            <label>
              Until
              <Input required type="datetime-local" name="endAt" />
            </label>
            <Button type="submit" disabled={state.isLoading}>
              Schedule maintenance
            </Button>
          </form>
          {services.currentData?.data.map((m) => (
            <article className={card} key={m.id}>
              <strong>
                {String(m.reference)} · {String(m.fleetNumber)} · {String(m.kind)}
              </strong>
              <p>
                {String(m.status)} · {span(m)}
                {m.cost != null ? ' · RWF ' + Number(m.cost).toLocaleString() : ''}
              </p>
              <p className="break-words">{String(m.description)}</p>
              {m.status === 'SCHEDULED' && (
                <form
                  className="flex flex-wrap gap-2"
                  onSubmit={(event) => {
                    event.preventDefault();
                    const cost = new FormData(event.currentTarget).get('cost');
                    void send(
                      '/maintenance/' + encodeURIComponent(m.id),
                      { status: 'COMPLETED', ...(cost ? { cost: Number(cost) } : {}) },
                      'PATCH',
                    );
                  }}
                >
                  <Input
                    aria-label="Cost"
                    type="number"
                    name="cost"
                    min="0"
                    step="1"
                    placeholder="Cost (RWF)"
                  />
                  <Button type="submit" disabled={state.isLoading}>
                    Mark completed
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    disabled={state.isLoading}
                    onClick={() =>
                      void send(
                        '/maintenance/' + encodeURIComponent(m.id),
                        { status: 'CANCELLED' },
                        'PATCH',
                      )
                    }
                  >
                    Cancel
                  </Button>
                </form>
              )}
            </article>
          ))}
        </>
      )}

      {enabled && view === 'fuel' && (
        <>
          <form className={form} onSubmit={submitter('/fuel', ['litres', 'cost', 'odometer'])}>
            <label>
              Vehicle
              <select required name="vehicleId" className={selectStyle}>
                {cars.map((v) => (
                  <option key={v.id} value={v.id}>
                    {vehicleName(v)} · {String(v.odometer)} km
                  </option>
                ))}
              </select>
            </label>
            <label>
              Litres
              <Input required type="number" name="litres" min="0.01" max="1000" step="0.01" />
            </label>
            <label>
              Cost (RWF)
              <Input required type="number" name="cost" min="0" step="1" />
            </label>
            <label>
              Odometer (km)
              <Input required type="number" name="odometer" min="0" step="1" />
            </label>
            <Button type="submit" disabled={state.isLoading}>
              Log fuel
            </Button>
          </form>
          {fuel.currentData?.data.map((f) => (
            <article className={card} key={f.id}>
              <strong>
                {String(f.fleetNumber)} · {String(f.litres)} L · RWF{' '}
                {Number(f.cost).toLocaleString()}
              </strong>
              <p>
                {String(f.odometer)} km · {String(f.actorName)} · {when(f.at)}
              </p>
            </article>
          ))}
        </>
      )}

      {enabled && (
        <div className="flex gap-3">
          <Button disabled={page === 1} onClick={() => setPage(page - 1)}>
            Previous
          </Button>
          <Button
            disabled={page >= (paged.currentData?.meta?.totalPages ?? 1)}
            onClick={() => setPage(page + 1)}
          >
            Next
          </Button>
        </div>
      )}
    </div>
  );
}
