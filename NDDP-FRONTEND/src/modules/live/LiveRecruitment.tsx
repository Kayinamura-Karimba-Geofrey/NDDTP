import { useState, type FormEvent } from 'react';
import { NavLink } from 'react-router-dom';
import { Button, Input } from '@/components/ui';
import { PageHeader } from '@/components/shared/PageHeader';
import { useAppSelector } from '@/store';
import { LazyDetails } from './LazyDetails';
import { useLiveListQuery, useSaveLiveRecordMutation, type Row } from './api';

const labels: Record<string, string> = {
  dashboard: 'Open vacancies',
  'candidate-portal': 'Open vacancies',
  vacancies: 'Manage vacancies',
  applications: 'All applications',
  screening: 'Screening',
  interviews: 'Interviews',
  offers: 'Offers',
};
// Pipeline views filter by stage.
const stageViews: Record<string, string> = {
  screening: 'SCREENING',
  interviews: 'INTERVIEW',
  offers: 'OFFER',
};
const next: Record<string, string[]> = {
  APPLIED: ['SCREENING'],
  SCREENING: ['INTERVIEW'],
  INTERVIEW: ['OFFER'],
  OFFER: ['HIRED'],
};
const closedStages = ['HIRED', 'REJECTED', 'WITHDRAWN'];
const selectStyle = 'block w-full rounded-md border bg-background p-2';
const card = 'space-y-2 rounded-xl border bg-card p-5';
const form = 'grid max-w-xl gap-4 rounded-xl border bg-card p-5';
function errorText(error: unknown) {
  const data = (error as { data?: { message?: unknown } })?.data;
  return typeof data?.message === 'string'
    ? data.message
    : 'Could not save. Refresh and try again.';
}
function History({ id }: { id: string }) {
  const trail = useLiveListQuery(
    { service: 'recruitment', path: '/applications/' + encodeURIComponent(id) + '/history' },
    { refetchOnMountOrArgChange: true },
  );
  if (trail.isError) return <p role="alert">History unavailable.</p>;
  if (!trail.currentData) return <p role="status">Loading…</p>;
  return (
    <ol className="list-decimal pl-5">
      {trail.currentData.data.map((h) => (
        <li key={h.id}>
          {String(h.toStage)} · {new Date(String(h.at)).toLocaleString()}
          {h.note ? ' · ' + String(h.note) : ''}
        </li>
      ))}
    </ol>
  );
}
export default function LiveRecruitment({ view }: { view: string }) {
  const user = useAppSelector((s) => s.auth.user);
  const manage =
    !!user?.roles.includes('SUPER_ADMIN') ||
    !!user?.permissions.some((p) => p === '*' || p === 'recruitment.manage');
  const links = [
    'dashboard',
    ...(manage ? ['vacancies', 'applications', 'screening', 'interviews', 'offers'] : []),
  ];
  const portal = view === 'dashboard' || view === 'candidate-portal';
  const enabled = portal || links.includes(view);
  const pipeline = view === 'applications' || view in stageViews;
  const [page, setPage] = useState(1);
  const [stage, setStage] = useState('');
  const [message, setMessage] = useState('');
  const [save, state] = useSaveLiveRecordMutation();
  const options = { refetchOnMountOrArgChange: true };
  const vacancies = useLiveListQuery(
    {
      service: 'recruitment',
      path: '/vacancies?limit=100' + (view === 'vacancies' ? '&status=ALL' : ''),
    },
    { ...options, skip: !enabled || !(portal || view === 'vacancies' || view === 'applications') },
  );
  const filter = stageViews[view] ?? stage;
  const applications = useLiveListQuery(
    {
      service: 'recruitment',
      path: portal
        ? '/applications/me?page=' + page
        : '/applications?page=' + page + (filter ? '&stage=' + filter : ''),
    },
    { ...options, skip: !enabled || !(portal || pipeline) },
  );
  async function send(path: string, body: Record<string, unknown>, method: 'POST' | 'PATCH') {
    setMessage('');
    const result = await save({ service: 'recruitment', path, method, body });
    setMessage(result.error ? errorText(result.error) : 'Saved');
    return !result.error;
  }
  function submitter(path: string, numbers: string[] = []) {
    return async (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      const target = event.currentTarget;
      const body: Record<string, unknown> = Object.fromEntries(new FormData(target));
      for (const key of numbers) body[key] = Number(body[key]);
      for (const key of Object.keys(body)) if (body[key] === '') delete body[key];
      if (await send(path, body, 'POST')) target.reset();
    };
  }
  const move = (row: Row, to: string, note = '') =>
    send('/applications/' + encodeURIComponent(row.id) + '/stage', { stage: to, note }, 'PATCH');
  const applied = new Set(
    applications.currentData?.data
      .filter((a) => !['REJECTED', 'WITHDRAWN'].includes(String(a.stage)))
      .map((a) => String(a.vacancyId)),
  );
  const openVacancies = vacancies.currentData?.data.filter((v) => v.status === 'OPEN') ?? [];
  const pages = (
    <div className="flex gap-3">
      <Button disabled={page === 1} onClick={() => setPage(page - 1)}>
        Previous
      </Button>
      <Button
        disabled={page >= (applications.currentData?.meta?.totalPages ?? 1)}
        onClick={() => setPage(page + 1)}
      >
        Next
      </Button>
    </div>
  );
  return (
    <div className="space-y-5">
      <PageHeader
        breadcrumbs={[{ label: 'Dashboard', path: '/dashboard' }, { label: 'Recruitment' }]}
        title={labels[view] || 'Recruitment'}
      />
      <nav className="flex flex-wrap gap-2">
        {links.map((key) => (
          <NavLink
            key={key}
            to={'/recruitment/' + key}
            className={
              key === view || (key === 'dashboard' && portal)
                ? 'rounded-md bg-primary px-3 py-2 text-primary-foreground'
                : 'rounded-md bg-muted px-3 py-2'
            }
          >
            {labels[key]}
          </NavLink>
        ))}
      </nav>
      {!enabled && <p>This view is unavailable for your account or service configuration.</p>}
      {[vacancies, applications].some((q) => q.isError) && (
        <p role="alert">Unable to load recruitment records. Refresh to retry.</p>
      )}
      {[vacancies, applications].some((q) => q.isFetching) && <p role="status">Loading…</p>}
      {message && <p role="status">{message}</p>}

      {enabled && view === 'vacancies' && (
        <form className={form} onSubmit={submitter('/vacancies', ['positions'])}>
          <label>
            Job title
            <Input required name="title" maxLength={160} />
          </label>
          <label>
            Department
            <Input required name="department" maxLength={80} />
          </label>
          <label>
            Location
            <Input required name="location" maxLength={120} />
          </label>
          <label>
            Employment type
            <select name="employmentType" className={selectStyle}>
              <option>Permanent</option>
              <option>Contract</option>
              <option>Temporary</option>
            </select>
          </label>
          <label>
            Positions
            <Input required type="number" name="positions" min="1" max="100" defaultValue="1" />
          </label>
          <label>
            Closing date
            <Input required type="date" name="closingDate" />
          </label>
          <label>
            Description
            <textarea name="description" maxLength={4000} rows={4} className={selectStyle} />
          </label>
          <Button type="submit" disabled={state.isLoading}>
            Post vacancy
          </Button>
        </form>
      )}

      {enabled && (portal || view === 'vacancies') && vacancies.currentData && (
        <section className="space-y-3">
          {portal && <h2 className="text-lg font-semibold">Open vacancies</h2>}
          {!vacancies.currentData.data.length && <p>No vacancies.</p>}
          {vacancies.currentData.data.map((v) => (
            <article className={card} key={v.id}>
              <strong className="break-words">
                {String(v.reference)} · {String(v.title)}
              </strong>
              <p>
                {String(v.department)} · {String(v.location)} · {String(v.employmentType)} ·{' '}
                {String(v.positions)} position(s) · closes {String(v.closingDate)}
              </p>
              {v.description ? (
                <p className="whitespace-pre-wrap break-words">{String(v.description)}</p>
              ) : null}
              {view === 'vacancies' ? (
                <div className="flex flex-wrap items-center gap-3">
                  <span>
                    {String(v.status)} · {String(v.hiredCount)} hired
                  </span>
                  {v.status !== 'FILLED' && (
                    <Button
                      variant="outline"
                      disabled={state.isLoading}
                      onClick={() =>
                        void send(
                          '/vacancies/' + encodeURIComponent(v.id),
                          { status: v.status === 'OPEN' ? 'CLOSED' : 'OPEN' },
                          'PATCH',
                        )
                      }
                    >
                      {v.status === 'OPEN' ? 'Close vacancy' : 'Reopen vacancy'}
                    </Button>
                  )}
                </div>
              ) : applied.has(v.id) ? (
                <p>You have applied.</p>
              ) : (
                <details>
                  <summary className="cursor-pointer underline">Apply</summary>
                  <form className="mt-3 grid max-w-xl gap-3" onSubmit={submitter('/applications')}>
                    <input type="hidden" name="vacancyId" value={v.id} />
                    <label>
                      Cover note
                      <textarea
                        name="coverNote"
                        maxLength={2000}
                        rows={3}
                        className={selectStyle}
                      />
                    </label>
                    <Button type="submit" disabled={state.isLoading}>
                      Submit application
                    </Button>
                  </form>
                </details>
              )}
            </article>
          ))}
        </section>
      )}

      {enabled && view === 'applications' && (
        <form className={form} onSubmit={submitter('/applications')}>
          <strong>Record an external candidate</strong>
          <label>
            Vacancy
            <select required name="vacancyId" className={selectStyle}>
              {openVacancies.map((v) => (
                <option key={v.id} value={v.id}>
                  {String(v.reference)} · {String(v.title)}
                </option>
              ))}
            </select>
          </label>
          <label>
            Candidate name
            <Input required name="candidateName" maxLength={160} />
          </label>
          <label>
            Candidate email
            <Input required type="email" name="candidateEmail" maxLength={254} />
          </label>
          <label>
            Candidate phone
            <Input name="candidatePhone" maxLength={40} />
          </label>
          <label>
            Notes
            <textarea name="coverNote" maxLength={2000} rows={3} className={selectStyle} />
          </label>
          <Button type="submit" disabled={state.isLoading || !openVacancies.length}>
            Record application
          </Button>
        </form>
      )}

      {enabled && (portal || pipeline) && applications.currentData && (
        <section className="space-y-3">
          <h2 className="text-lg font-semibold">
            {portal ? 'My applications' : labels[view] || 'Applications'}
          </h2>
          {view === 'applications' && (
            <label className="block max-w-xs">
              Stage
              <select
                className={selectStyle}
                value={stage}
                onChange={(e) => {
                  setStage(e.target.value);
                  setPage(1);
                }}
              >
                <option value="">All stages</option>
                {['APPLIED', 'SCREENING', 'INTERVIEW', 'OFFER', ...closedStages].map((s) => (
                  <option key={s}>{s}</option>
                ))}
              </select>
            </label>
          )}
          {!applications.currentData.data.length && <p>No applications.</p>}
          {applications.currentData.data.map((a) => {
            const open = !closedStages.includes(String(a.stage));
            const mine = a.userId === user?.id || portal;
            return (
              <article className={card} key={a.id}>
                <strong className="break-words">
                  {String(a.reference)} · {String(a.vacancyTitle)}
                  {!portal && ' · ' + String(a.candidateName)}
                </strong>
                <p>
                  {String(a.stage)} · {String(a.source)} · submitted{' '}
                  {new Date(String(a.submittedAt)).toLocaleDateString()}
                </p>
                {!portal && (
                  <p className="break-words">
                    {String(a.candidateEmail)}
                    {a.candidatePhone ? ' · ' + String(a.candidatePhone) : ''}
                  </p>
                )}
                {a.coverNote ? (
                  <p className="whitespace-pre-wrap break-words">{String(a.coverNote)}</p>
                ) : null}
                <LazyDetails summary="History">
                  <History id={a.id} />
                </LazyDetails>
                {open && portal && (
                  <Button
                    variant="outline"
                    disabled={state.isLoading}
                    onClick={() => {
                      if (window.confirm('Withdraw this application?')) void move(a, 'WITHDRAWN');
                    }}
                  >
                    Withdraw
                  </Button>
                )}
                {open && !portal && !mine && (
                  <form
                    className="flex flex-wrap gap-3"
                    onSubmit={(event) => {
                      event.preventDefault();
                      const data = new FormData(event.currentTarget);
                      void move(a, String(data.get('stage')), String(data.get('note') ?? ''));
                    }}
                  >
                    <select
                      required
                      name="stage"
                      aria-label="Next stage"
                      className="rounded-md border bg-background p-2"
                      defaultValue=""
                    >
                      <option value="">Choose next step</option>
                      {next[String(a.stage)]?.map((s) => (
                        <option key={s} value={s}>
                          Move to {s}
                        </option>
                      ))}
                      <option value="REJECTED">Reject</option>
                      {a.source === 'EXTERNAL' && <option value="WITHDRAWN">Withdrawn</option>}
                    </select>
                    <Input
                      aria-label="Note"
                      name="note"
                      placeholder="Optional note"
                      maxLength={2000}
                    />
                    <Button type="submit" disabled={state.isLoading}>
                      Update stage
                    </Button>
                  </form>
                )}
              </article>
            );
          })}
          {pages}
        </section>
      )}
    </div>
  );
}
