import { useState } from 'react';
import { NavLink } from 'react-router-dom';
import { Button, Input } from '@/components/ui';
import { PageHeader } from '@/components/shared/PageHeader';
import { useAppSelector } from '@/store';
import { useLiveListQuery, useSaveLiveRecordMutation, type Row } from './api';

const labels: Record<string, string> = {
  dashboard: 'Visitors',
  'requests/mine': 'My visitors',
  'requests/pending': 'Visit approvals',
  'check-in': 'Gate check-in',
  'on-site': 'On site',
  history: 'Visit history',
  sites: 'Sites',
  blacklist: 'Denied list',
};
const idTypes = [
  ['NATIONAL_ID', 'National ID'],
  ['PASSPORT', 'Passport'],
  ['OTHER', 'Other'],
];
const selectStyle = 'block w-full rounded-md border bg-background p-2';
const card = 'space-y-2 rounded-xl border bg-card p-5';
const form = 'grid max-w-xl gap-4 rounded-xl border bg-card p-5';
const when = (value: unknown) => new Date(String(value)).toLocaleString();
function errorText(error: unknown) {
  const data = (error as { data?: { message?: unknown } })?.data;
  return typeof data?.message === 'string'
    ? data.message
    : 'Could not save. Refresh and try again.';
}
function formBody(target: HTMLFormElement) {
  const body: Record<string, unknown> = Object.fromEntries(new FormData(target));
  for (const key of Object.keys(body)) if (body[key] === '') delete body[key];
  // datetime-local fields become the UTC timestamps the service expects.
  for (const key of ['startAt', 'endAt'])
    if (typeof body[key] === 'string') body[key] = new Date(body[key] as string).toISOString();
  return body;
}
function Visit({ row }: { row: Row }) {
  return (
    <>
      <strong className="break-words">
        {String(row.reference)} · {String(row.visitorName)}
        {row.organisation ? ' (' + String(row.organisation) + ')' : ''}
      </strong>
      <p>
        {String(row.status).replace('_', ' ')} · {String(row.siteCode)} · {when(row.startAt)} –{' '}
        {when(row.endAt)}
      </p>
      {row.denied === true && (
        <p role="alert" className="font-semibold text-destructive">
          On the denied list
        </p>
      )}
      <p className="break-words">
        {String(row.idType).replace('_', ' ')} {String(row.idNumber)} · host {String(row.hostName)}{' '}
        · {String(row.purpose)}
      </p>
      {row.badge ? (
        <p>
          Badge {String(row.badge)} · in {when(row.checkedInAt)} by {String(row.checkedInBy)}
          {row.checkedOutAt ? ' · out ' + when(row.checkedOutAt) : ''}
        </p>
      ) : null}
      {row.decidedByName ? <p>Decided by {String(row.decidedByName)}</p> : null}
      {row.comments ? <p className="break-words">Comments: {String(row.comments)}</p> : null}
    </>
  );
}
export default function LiveVisitor({ view }: { view: string }) {
  const user = useAppSelector((s) => s.auth.user);
  const officer =
    !!user?.roles.includes('SUPER_ADMIN') ||
    !!user?.permissions.some((p) => p === '*' || p === 'visitor.manage');
  // Everyone hosts visitors; the dashboard is the security overview for officers.
  const shown =
    view === 'requests/new' || (view === 'dashboard' && !officer) ? 'requests/mine' : view;
  const links = [
    ...(officer ? ['dashboard'] : []),
    'requests/mine',
    ...(officer
      ? ['requests/pending', 'check-in', 'on-site', 'history', 'sites', 'blacklist']
      : []),
  ];
  const enabled = links.includes(shown);
  const [page, setPage] = useState(1);
  const [search, setSearch] = useState('');
  const [message, setMessage] = useState('');
  const [save, state] = useSaveLiveRecordMutation();
  const options = { refetchOnMountOrArgChange: true };
  const visitPaths: Record<string, string> = {
    'requests/mine': '/visits/me?page=' + page,
    'requests/pending': '/visits/pending?page=' + page,
    'check-in': '/visits/arrivals?page=' + page,
    'on-site': '/visits/on-site?page=' + page,
    history: '/visits?page=' + page + (search ? '&search=' + encodeURIComponent(search) : ''),
  };
  const visits = useLiveListQuery(
    { service: 'visitor', path: visitPaths[shown] ?? '' },
    { ...options, skip: !enabled || !visitPaths[shown] },
  );
  const sites = useLiveListQuery(
    { service: 'visitor', path: '/sites' + (shown === 'sites' ? '?status=ALL' : '') },
    { ...options, skip: !enabled || !['requests/mine', 'sites'].includes(shown) },
  );
  const summary = useLiveListQuery(
    { service: 'visitor', path: '/summary' },
    { ...options, skip: !enabled || shown !== 'dashboard' },
  );
  const denied = useLiveListQuery(
    { service: 'visitor', path: '/denied?status=ALL&page=' + page },
    { ...options, skip: !enabled || shown !== 'blacklist' },
  );
  const queries = [visits, sites, summary, denied];
  const paged = shown === 'blacklist' ? denied : visits;
  async function send(path: string, body: Record<string, unknown>, method: 'POST' | 'PATCH') {
    setMessage('');
    const result = await save({ service: 'visitor', path, method, body });
    setMessage(result.error ? errorText(result.error) : 'Saved');
    return !result.error;
  }
  const visitPath = (row: Row) => '/visits/' + encodeURIComponent(row.id);
  const openSites = sites.currentData?.data.filter((s) => s.active) ?? [];
  return (
    <div className="space-y-5">
      <PageHeader
        breadcrumbs={[{ label: 'Dashboard', path: '/dashboard' }, { label: 'Visitors' }]}
        title={labels[shown] || 'Visitors'}
      />
      <nav className="flex flex-wrap gap-2">
        {links.map((key) => (
          <NavLink
            key={key}
            to={'/visitors/' + key}
            className={
              key === shown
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
        <p role="alert">Unable to load visitor records. Refresh to retry.</p>
      )}
      {queries.some((q) => q.isFetching) && <p role="status">Loading…</p>}
      {message && <p role="status">{message}</p>}

      {enabled && shown === 'dashboard' && summary.currentData && (
        <section className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {!summary.currentData.data.length && <p>No open sites.</p>}
          {summary.currentData.data.map((s) => (
            <article className={card} key={String(s.siteId)}>
              <strong>
                {String(s.code)} · {String(s.name)}
              </strong>
              <p>
                {String(s.onSite)} on site · {String(s.expected)} expected · {String(s.pending)}{' '}
                awaiting approval
              </p>
            </article>
          ))}
        </section>
      )}

      {enabled && shown === 'requests/mine' && (
        <form
          className={form}
          onSubmit={async (event) => {
            event.preventDefault();
            const target = event.currentTarget;
            if (await send('/visits', formBody(target), 'POST')) target.reset();
          }}
        >
          <strong>Request a visit</strong>
          <label>
            Site
            <select required name="siteId" className={selectStyle}>
              {openSites.map((s) => (
                <option key={s.id} value={s.id}>
                  {String(s.code)} · {String(s.name)}
                </option>
              ))}
            </select>
          </label>
          <label>
            Visitor name
            <Input required name="visitorName" maxLength={120} />
          </label>
          <label>
            Organisation
            <Input name="organisation" maxLength={120} />
          </label>
          <label>
            Identity document
            <select required name="idType" className={selectStyle}>
              {idTypes.map(([value, name]) => (
                <option key={value} value={value}>
                  {name}
                </option>
              ))}
            </select>
          </label>
          <label>
            Document number
            <Input required name="idNumber" maxLength={40} />
          </label>
          <label>
            Purpose
            <Input required name="purpose" maxLength={1000} />
          </label>
          <label>
            Arrives
            <Input required type="datetime-local" name="startAt" />
          </label>
          <label>
            Leaves
            <Input required type="datetime-local" name="endAt" />
          </label>
          <Button type="submit" disabled={state.isLoading || !openSites.length}>
            Request visit
          </Button>
        </form>
      )}

      {enabled && shown === 'history' && (
        <label className="block max-w-sm">
          Search by visitor or reference
          <Input
            value={search}
            onChange={(e) => {
              setSearch(e.target.value);
              setPage(1);
            }}
          />
        </label>
      )}

      {enabled && visitPaths[shown] && visits.currentData && (
        <section className="space-y-3">
          {!visits.currentData.data.length && <p>No visits.</p>}
          {visits.currentData.data.map((row) => (
            <article className={card} key={row.id}>
              <Visit row={row} />
              {shown === 'requests/mine' &&
                ['PENDING', 'APPROVED'].includes(String(row.status)) && (
                  <Button
                    disabled={state.isLoading}
                    onClick={() => void send(visitPath(row), { status: 'CANCELLED' }, 'PATCH')}
                  >
                    Cancel visit
                  </Button>
                )}
              {shown === 'requests/pending' && (
                <form
                  className="grid max-w-xl gap-3"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void send(visitPath(row), formBody(event.currentTarget), 'PATCH');
                  }}
                >
                  <select
                    required
                    name="status"
                    aria-label="Decision"
                    className={selectStyle}
                    defaultValue=""
                  >
                    <option value="">Choose decision</option>
                    <option value="APPROVED">Approve</option>
                    <option value="REJECTED">Reject</option>
                  </select>
                  <Input
                    aria-label="Comments"
                    name="comments"
                    maxLength={1000}
                    placeholder="Comments"
                  />
                  <Button type="submit" disabled={state.isLoading}>
                    Confirm decision
                  </Button>
                </form>
              )}
              {shown === 'check-in' && (
                <form
                  className="flex flex-wrap gap-2"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void send(
                      visitPath(row),
                      { ...formBody(event.currentTarget), status: 'CHECKED_IN' },
                      'PATCH',
                    );
                  }}
                >
                  <Input
                    required
                    aria-label="Badge number"
                    name="badge"
                    maxLength={20}
                    placeholder="Badge number"
                  />
                  <Button type="submit" disabled={state.isLoading}>
                    Check in
                  </Button>
                </form>
              )}
              {shown === 'on-site' && (
                <Button
                  disabled={state.isLoading}
                  onClick={() => void send(visitPath(row), { status: 'CHECKED_OUT' }, 'PATCH')}
                >
                  Check out
                </Button>
              )}
            </article>
          ))}
        </section>
      )}

      {enabled && shown === 'sites' && (
        <form
          className={form}
          onSubmit={async (event) => {
            event.preventDefault();
            const target = event.currentTarget;
            if (await send('/sites', formBody(target), 'POST')) target.reset();
          }}
        >
          <strong>Add a site</strong>
          <label>
            Code
            <Input required name="code" maxLength={20} pattern="[A-Za-z0-9\-]{2,20}" />
          </label>
          <label>
            Name
            <Input required name="name" maxLength={200} />
          </label>
          <label>
            Location
            <Input required name="location" maxLength={200} />
          </label>
          <Button type="submit" disabled={state.isLoading}>
            Add site
          </Button>
        </form>
      )}
      {enabled && shown === 'sites' && sites.currentData && (
        <section className="space-y-3">
          {sites.currentData.data.map((s) => (
            <article className={card} key={s.id}>
              <strong>
                {String(s.code)} · {String(s.name)}
              </strong>
              <p>
                {String(s.location)} · {s.active ? 'Open' : 'Closed to new visits'}
              </p>
              <Button
                disabled={state.isLoading}
                onClick={() =>
                  void send('/sites/' + encodeURIComponent(s.id), { active: !s.active }, 'PATCH')
                }
              >
                {s.active ? 'Close' : 'Reopen'} {String(s.code)}
              </Button>
            </article>
          ))}
        </section>
      )}

      {enabled && shown === 'blacklist' && (
        <form
          className={form}
          onSubmit={async (event) => {
            event.preventDefault();
            const target = event.currentTarget;
            if (await send('/denied', formBody(target), 'POST')) target.reset();
          }}
        >
          <strong>Deny a person entry</strong>
          <label>
            Name
            <Input required name="name" maxLength={120} />
          </label>
          <label>
            Identity document
            <select required name="idType" className={selectStyle}>
              {idTypes.map(([value, name]) => (
                <option key={value} value={value}>
                  {name}
                </option>
              ))}
            </select>
          </label>
          <label>
            Document number
            <Input required name="idNumber" maxLength={40} />
          </label>
          <label>
            Reason
            <Input required name="reason" maxLength={1000} />
          </label>
          <Button type="submit" disabled={state.isLoading}>
            Add to denied list
          </Button>
        </form>
      )}
      {enabled && shown === 'blacklist' && denied.currentData && (
        <section className="space-y-3">
          {!denied.currentData.data.length && <p>Nobody is on the denied list.</p>}
          {denied.currentData.data.map((d) => (
            <article className={card} key={d.id}>
              <strong className="break-words">
                {String(d.name)} · {String(d.idType).replace('_', ' ')} {String(d.idNumber)}
              </strong>
              <p className="break-words">{String(d.reason)}</p>
              <p>
                Added by {String(d.addedByName)} on {when(d.addedAt)}
                {d.active ? '' : ' · lifted by ' + String(d.liftedByName)}
              </p>
              {d.active === true &&
                (d.addedBy === user?.id ? (
                  <p>Another security officer must lift your denial.</p>
                ) : (
                  <Button
                    disabled={state.isLoading}
                    onClick={() =>
                      void send('/denied/' + encodeURIComponent(d.id), { active: false }, 'PATCH')
                    }
                  >
                    Lift denial
                  </Button>
                ))}
            </article>
          ))}
        </section>
      )}

      {enabled && (visitPaths[shown] || shown === 'blacklist') && (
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
