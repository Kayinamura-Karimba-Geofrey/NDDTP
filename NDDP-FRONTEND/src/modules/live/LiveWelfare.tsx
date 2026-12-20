import { useState, type FormEvent } from 'react';
import { NavLink } from 'react-router-dom';
import { Button, Input } from '@/components/ui';
import { PageHeader } from '@/components/shared/PageHeader';
import { useAppSelector } from '@/store';
import { useLiveListQuery, useSaveLiveRecordMutation, type Row } from './api';

const labels: Record<string, string> = {
  dashboard: 'My welfare',
  'my-welfare': 'My welfare',
  assistance: 'My welfare',
  'assistance/new': 'Request assistance',
  programs: 'Welfare programs',
  approvals: 'Requests to review',
  applications: 'All requests',
};
const personalViews = ['dashboard', 'my-welfare', 'assistance', 'assistance/new'];
const statuses = ['PENDING', 'APPROVED', 'REJECTED', 'PAID', 'CANCELLED'];
const selectStyle = 'block w-full rounded-md border bg-background p-2';
const card = 'space-y-2 rounded-xl border bg-card p-5';
const form = 'grid max-w-xl gap-4 rounded-xl border bg-card p-5';
const rwf = new Intl.NumberFormat(undefined, {
  style: 'currency',
  currency: 'RWF',
  maximumFractionDigits: 0,
});
const amount = (value: unknown) =>
  value === null || value === undefined ? '—' : rwf.format(Number(value));
function errorText(error: unknown) {
  const data = (error as { data?: { message?: unknown } })?.data;
  return typeof data?.message === 'string'
    ? data.message
    : 'Could not save. Refresh and try again.';
}
export default function LiveWelfare({ view }: { view: string }) {
  const user = useAppSelector((s) => s.auth.user);
  const manage =
    !!user?.roles.includes('SUPER_ADMIN') ||
    !!user?.permissions.some((p) => p === '*' || p === 'welfare.manage');
  const links = ['dashboard', 'programs', ...(manage ? ['approvals', 'applications'] : [])];
  const personal = personalViews.includes(view);
  const enabled = personal || links.includes(view);
  const [page, setPage] = useState(1);
  const [status, setStatus] = useState('');
  const [message, setMessage] = useState('');
  const [save, state] = useSaveLiveRecordMutation();
  const options = { refetchOnMountOrArgChange: true };
  const programs = useLiveListQuery(
    {
      service: 'welfare',
      path: '/programs' + (view === 'programs' && manage ? '?status=ALL' : ''),
    },
    { ...options, skip: !enabled },
  );
  const requests = useLiveListQuery(
    {
      service: 'welfare',
      path:
        (personal ? '/requests/me' : view === 'approvals' ? '/requests/pending' : '/requests') +
        '?page=' +
        page +
        (view === 'applications' && status ? '&status=' + status : ''),
    },
    { ...options, skip: !enabled || view === 'programs' },
  );
  async function send(path: string, body: Record<string, unknown>, method: 'POST' | 'PATCH') {
    setMessage('');
    const result = await save({ service: 'welfare', path, method, body });
    setMessage(result.error ? errorText(result.error) : 'Saved');
    return !result.error;
  }
  function submitter(
    path: string,
    numbers: string[],
    method: 'POST' | 'PATCH' = 'POST',
    flags: string[] = [],
  ) {
    return async (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      const target = event.currentTarget;
      const data = new FormData(target);
      const body: Record<string, unknown> = Object.fromEntries(data);
      for (const key of Object.keys(body)) if (body[key] === '') delete body[key];
      for (const key of numbers) if (key in body) body[key] = Number(body[key]);
      for (const key of flags) body[key] = data.get(key) === 'on';
      if (await send(path, body, method)) target.reset();
    };
  }
  const decide = (row: Row) =>
    submitter('/requests/' + encodeURIComponent(row.id) + '/status', ['approvedAmount'], 'PATCH');
  const active = programs.currentData?.data.filter((p) => p.status === 'ACTIVE') ?? [];
  return (
    <div className="space-y-5">
      <PageHeader
        breadcrumbs={[{ label: 'Dashboard', path: '/dashboard' }, { label: 'Welfare' }]}
        title={labels[view] || 'Welfare'}
      />
      <nav className="flex flex-wrap gap-2">
        {links.map((key) => (
          <NavLink
            key={key}
            to={'/welfare/' + key}
            className={
              key === view || (key === 'dashboard' && personal)
                ? 'rounded-md bg-primary px-3 py-2 text-primary-foreground'
                : 'rounded-md bg-muted px-3 py-2'
            }
          >
            {labels[key]}
          </NavLink>
        ))}
      </nav>
      {!enabled && <p>This view is unavailable for your account or service configuration.</p>}
      {[programs, requests].some((q) => q.isError) && (
        <p role="alert">Unable to load welfare records. Refresh to retry.</p>
      )}
      {[programs, requests].some((q) => q.isFetching) && <p role="status">Loading…</p>}
      {message && <p role="status">{message}</p>}

      {enabled && personal && (
        <form className={form} onSubmit={submitter('/requests', ['amount'], 'POST', ['urgent'])}>
          <strong>Request assistance</strong>
          <p className="text-sm text-muted-foreground">
            Your reason is visible only to you and welfare managers.
          </p>
          <label>
            Program
            <select required name="programId" className={selectStyle}>
              {active.map((p) => (
                <option key={p.id} value={p.id}>
                  {String(p.name)} · up to {amount(p.maxAward)}
                </option>
              ))}
            </select>
          </label>
          <label>
            Amount (RWF)
            <Input required type="number" name="amount" min="1" step="1" />
          </label>
          <label>
            Reason
            <textarea required name="reason" maxLength={4000} rows={4} className={selectStyle} />
          </label>
          <label className="flex items-center gap-2">
            <input type="checkbox" name="urgent" /> Urgent
          </label>
          <Button type="submit" disabled={state.isLoading || !active.length}>
            Submit request
          </Button>
        </form>
      )}

      {enabled && view === 'programs' && (
        <section className="space-y-3">
          {manage && (
            <form className={form} onSubmit={submitter('/programs', ['budget', 'maxAward'])}>
              <label>
                Program code
                <Input required name="code" maxLength={32} pattern="[A-Za-z0-9_\-]+" />
              </label>
              <label>
                Name
                <Input required name="name" maxLength={160} />
              </label>
              <label>
                Category
                <select name="category" className={selectStyle}>
                  <option>FINANCIAL</option>
                  <option>EMERGENCY</option>
                  <option>EDUCATION</option>
                  <option>HOUSING</option>
                  <option>HEALTH</option>
                </select>
              </label>
              <label>
                Budget (RWF)
                <Input required type="number" name="budget" min="0" step="1" />
              </label>
              <label>
                Maximum award per request (RWF)
                <Input required type="number" name="maxAward" min="1" step="1" />
              </label>
              <label>
                Description
                <Input name="description" maxLength={2000} />
              </label>
              <Button type="submit" disabled={state.isLoading}>
                Add program
              </Button>
            </form>
          )}
          {programs.currentData && !programs.currentData.data.length && <p>No programs.</p>}
          {programs.currentData?.data.map((p) => (
            <article className={card} key={p.id}>
              <strong className="break-words">
                {String(p.code)} · {String(p.name)}
              </strong>
              <p>
                {String(p.category)} · up to {amount(p.maxAward)} per request · {String(p.status)}
              </p>
              {p.description ? <p className="break-words">{String(p.description)}</p> : null}
              {manage && p.budget !== undefined && (
                <>
                  <p>
                    Budget {amount(p.budget)} · approved {amount(p.committed)} · remaining{' '}
                    {amount(p.remaining)}
                  </p>
                  <form
                    className="flex flex-wrap gap-3"
                    onSubmit={submitter(
                      '/programs/' + encodeURIComponent(p.id),
                      ['budget'],
                      'PATCH',
                    )}
                  >
                    <Input
                      aria-label="New budget"
                      name="budget"
                      type="number"
                      min="0"
                      step="1"
                      required
                      className="max-w-48"
                    />
                    <Button type="submit" disabled={state.isLoading}>
                      Set budget
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      disabled={state.isLoading}
                      onClick={() =>
                        void send(
                          '/programs/' + encodeURIComponent(p.id),
                          { status: p.status === 'ACTIVE' ? 'CLOSED' : 'ACTIVE' },
                          'PATCH',
                        )
                      }
                    >
                      {p.status === 'ACTIVE' ? 'Close program' : 'Reopen program'}
                    </Button>
                  </form>
                </>
              )}
            </article>
          ))}
        </section>
      )}

      {enabled && view !== 'programs' && requests.currentData && (
        <section className="space-y-3">
          <h2 className="text-lg font-semibold">{personal ? 'My requests' : labels[view]}</h2>
          {view === 'applications' && (
            <label className="block max-w-xs">
              Status
              <select
                className={selectStyle}
                value={status}
                onChange={(e) => {
                  setStatus(e.target.value);
                  setPage(1);
                }}
              >
                <option value="">All statuses</option>
                {statuses.map((s) => (
                  <option key={s}>{s}</option>
                ))}
              </select>
            </label>
          )}
          {!requests.currentData.data.length && <p>No requests.</p>}
          {requests.currentData.data.map((r) => (
            <article className={card} key={r.id}>
              <strong className="break-words">
                {String(r.reference)} · {String(r.programName)}
                {!personal && ' · ' + String(r.userName)}
                {r.urgent ? ' · URGENT' : ''}
              </strong>
              <p>
                {String(r.status)} · requested {amount(r.amount)}
                {r.approvedAmount ? ' · approved ' + amount(r.approvedAmount) : ''}
              </p>
              <p className="whitespace-pre-wrap break-words">{String(r.reason)}</p>
              {r.comments ? <p className="break-words">Comments: {String(r.comments)}</p> : null}
              {personal && r.status === 'PENDING' && (
                <Button
                  variant="outline"
                  disabled={state.isLoading}
                  onClick={() => {
                    if (window.confirm('Cancel this request?'))
                      void send(
                        '/requests/' + encodeURIComponent(r.id) + '/status',
                        { status: 'CANCELLED' },
                        'PATCH',
                      );
                  }}
                >
                  Cancel request
                </Button>
              )}
              {!personal && r.userId !== user?.id && r.status === 'PENDING' && (
                <form className="grid max-w-xl gap-3" onSubmit={decide(r)}>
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
                    aria-label="Approved amount"
                    name="approvedAmount"
                    type="number"
                    min="1"
                    step="1"
                    placeholder={'Full amount: ' + Number(r.amount)}
                  />
                  <Input
                    aria-label="Comments"
                    name="comments"
                    maxLength={2000}
                    placeholder="Comments"
                  />
                  <Button type="submit" disabled={state.isLoading}>
                    Confirm decision
                  </Button>
                </form>
              )}
              {!personal && r.userId !== user?.id && r.status === 'APPROVED' && (
                <Button
                  disabled={state.isLoading}
                  onClick={() =>
                    void send(
                      '/requests/' + encodeURIComponent(r.id) + '/status',
                      { status: 'PAID' },
                      'PATCH',
                    )
                  }
                >
                  Mark paid
                </Button>
              )}
            </article>
          ))}
          <div className="flex gap-3">
            <Button disabled={page === 1} onClick={() => setPage(page - 1)}>
              Previous
            </Button>
            <Button
              disabled={page >= (requests.currentData.meta?.totalPages ?? 1)}
              onClick={() => setPage(page + 1)}
            >
              Next
            </Button>
          </div>
        </section>
      )}
    </div>
  );
}
