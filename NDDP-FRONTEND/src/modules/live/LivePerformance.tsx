import { useState, type FormEvent, type ReactNode } from 'react';
import { NavLink } from 'react-router-dom';
import { Button, Input } from '@/components/ui';
import { PageHeader } from '@/components/shared/PageHeader';
import { useAppSelector } from '@/store';
import { useLiveListQuery, useSaveLiveRecordMutation, type Row } from './api';

const labels: Record<string, string> = {
  dashboard: 'My performance',
  'my-performance': 'My performance',
  objectives: 'My objectives',
  reviews: 'My reviews',
  approvals: 'Reviews to complete',
  'review-cycles': 'Review cycles',
};
const ratings = [
  '',
  'Unsatisfactory',
  'Needs improvement',
  'Meets expectations',
  'Exceeds expectations',
  'Outstanding',
];
const selectStyle = 'block w-full rounded-md border bg-background p-2';
const card = 'space-y-2 rounded-xl border bg-card p-5';
const form = 'grid max-w-xl gap-4 rounded-xl border bg-card p-5';
function rated(value: unknown) {
  const n = Number(value);
  return n ? n + ' · ' + ratings[n] : '—';
}
function errorText(error: unknown) {
  const data = (error as { data?: { message?: unknown } })?.data;
  return typeof data?.message === 'string'
    ? data.message
    : 'Could not save. Refresh and try again.';
}
function RatingSelect({ name, label }: { name: string; label: string }) {
  return (
    <label>
      {label}
      <select required name={name} className={selectStyle} defaultValue="">
        <option value="">Choose a rating</option>
        {[5, 4, 3, 2, 1].map((n) => (
          <option key={n} value={n}>
            {rated(n)}
          </option>
        ))}
      </select>
    </label>
  );
}
function Objectives({ userId }: { userId: string }) {
  const goals = useLiveListQuery(
    { service: 'performance', path: '/objectives?limit=100&userId=' + encodeURIComponent(userId) },
    { refetchOnMountOrArgChange: true },
  );
  if (goals.isError) return <p role="alert">Objectives unavailable.</p>;
  if (!goals.currentData) return <p role="status">Loading…</p>;
  if (!goals.currentData.data.length) return <p>No objectives recorded.</p>;
  return (
    <ul className="list-disc pl-5">
      {goals.currentData.data.map((g) => (
        <li key={g.id}>
          {String(g.title)} · {String(g.progress)}% · {String(g.status)} · due {String(g.dueDate)}
        </li>
      ))}
    </ul>
  );
}
export default function LivePerformance({ view }: { view: string }) {
  const user = useAppSelector((s) => s.auth.user);
  const can = (grant: string) =>
    !!user?.roles.includes('SUPER_ADMIN') ||
    !!user?.permissions.some((p) => p === '*' || p === grant);
  const manage = can('performance.manage');
  const review = can('performance.review');
  const links = [
    'dashboard',
    'objectives',
    'reviews',
    'review-cycles',
    ...(review ? ['approvals'] : []),
  ];
  const home = view === 'dashboard' || view === 'my-performance';
  const enabled = home || links.includes(view);
  const showGoals = home || view === 'objectives';
  const showReviews = home || view === 'reviews';
  const [page, setPage] = useState(1);
  const [message, setMessage] = useState('');
  const [save, state] = useSaveLiveRecordMutation();
  const options = { refetchOnMountOrArgChange: true };
  const goals = useLiveListQuery(
    { service: 'performance', path: '/objectives/me?page=' + page },
    { ...options, skip: !enabled || !showGoals },
  );
  const reviews = useLiveListQuery(
    {
      service: 'performance',
      path: (view === 'approvals' ? '/reviews/pending' : '/reviews/me') + '?page=' + page,
    },
    { ...options, skip: !enabled || !(showReviews || view === 'approvals') },
  );
  const cycles = useLiveListQuery(
    { service: 'performance', path: '/cycles' },
    { ...options, skip: !enabled || !(showReviews || view === 'review-cycles') },
  );
  const queries = [goals, reviews, cycles];
  async function send(path: string, body: Record<string, unknown>, method: 'POST' | 'PATCH') {
    setMessage('');
    const result = await save({ service: 'performance', path, method, body });
    setMessage(result.error ? errorText(result.error) : 'Saved');
    return !result.error;
  }
  function submitter(path: string, numbers: string[] = [], method: 'POST' | 'PATCH' = 'POST') {
    return async (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      const target = event.currentTarget;
      const body: Record<string, unknown> = Object.fromEntries(new FormData(target));
      for (const key of numbers) body[key] = Number(body[key]);
      if (await send(path, body, method)) target.reset();
    };
  }
  const submitted = new Set(reviews.currentData?.data.map((r) => String(r.cycleId)));
  const open = cycles.currentData?.data.filter((c) => c.status === 'OPEN' && !submitted.has(c.id));
  const pages = (list: typeof goals) => (
    <div className="flex gap-3">
      <Button disabled={page === 1} onClick={() => setPage(page - 1)}>
        Previous
      </Button>
      <Button
        disabled={page >= (list.currentData?.meta?.totalPages ?? 1)}
        onClick={() => setPage(page + 1)}
      >
        Next
      </Button>
    </div>
  );
  return (
    <div className="space-y-5">
      <PageHeader
        breadcrumbs={[{ label: 'Dashboard', path: '/dashboard' }, { label: 'Performance' }]}
        title={labels[view] || 'Performance'}
      />
      <nav className="flex flex-wrap gap-2">
        {links.map((key) => (
          <NavLink
            key={key}
            to={'/performance/' + key}
            className={
              key === view || (key === 'dashboard' && home)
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
        <p role="alert">Unable to load performance records. Refresh to retry.</p>
      )}
      {queries.some((q) => q.isFetching) && <p role="status">Loading…</p>}
      {message && <p role="status">{message}</p>}

      {enabled && showGoals && (
        <section className="space-y-3">
          <h2 className="text-lg font-semibold">Objectives</h2>
          <form className={form} onSubmit={submitter('/objectives')}>
            <label>
              Objective
              <Input required name="title" maxLength={160} />
            </label>
            <label>
              Details
              <Input name="description" maxLength={1000} />
            </label>
            <label>
              Due date
              <Input required type="date" name="dueDate" />
            </label>
            <Button type="submit" disabled={state.isLoading}>
              Add objective
            </Button>
          </form>
          {goals.currentData && !goals.currentData.data.length && <p>No objectives yet.</p>}
          {goals.currentData?.data.map((g) => (
            <article className={card} key={g.id}>
              <strong className="break-words">{String(g.title)}</strong>
              <p>
                {String(g.status)} · {String(g.progress)}% · due {String(g.dueDate)}
              </p>
              {g.description ? <p className="break-words">{String(g.description)}</p> : null}
              {g.status === 'ACTIVE' && (
                <form
                  className="flex flex-wrap gap-3"
                  onSubmit={submitter(
                    '/objectives/' + encodeURIComponent(g.id),
                    ['progress'],
                    'PATCH',
                  )}
                >
                  <Input
                    aria-label="Progress"
                    name="progress"
                    type="number"
                    min="0"
                    max="100"
                    required
                    defaultValue={String(g.progress)}
                    className="max-w-32"
                  />
                  <Button type="submit" disabled={state.isLoading}>
                    Update progress
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    disabled={state.isLoading}
                    onClick={() => {
                      if (window.confirm('Cancel this objective?'))
                        void send(
                          '/objectives/' + encodeURIComponent(g.id),
                          { status: 'CANCELLED' },
                          'PATCH',
                        );
                    }}
                  >
                    Cancel objective
                  </Button>
                </form>
              )}
            </article>
          ))}
          {view === 'objectives' && pages(goals)}
        </section>
      )}

      {enabled && showReviews && (
        <section className="space-y-3">
          <h2 className="text-lg font-semibold">Reviews</h2>
          {open && open.length > 0 && (
            <form className={form} onSubmit={submitter('/reviews', ['selfRating'])}>
              <label>
                Review cycle
                <select required name="cycleId" className={selectStyle}>
                  {open.map((c) => (
                    <option key={c.id} value={c.id}>
                      {String(c.name)}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Self-assessment
                <textarea
                  required
                  name="selfAssessment"
                  maxLength={4000}
                  rows={5}
                  className={selectStyle}
                />
              </label>
              <RatingSelect name="selfRating" label="Self rating" />
              <Button type="submit" disabled={state.isLoading}>
                Submit self-assessment
              </Button>
            </form>
          )}
          {reviews.currentData && !reviews.currentData.data.length && <p>No reviews yet.</p>}
          {reviews.currentData?.data.map((r) => (
            <ReviewCard key={r.id} row={r} />
          ))}
          {view === 'reviews' && pages(reviews)}
        </section>
      )}

      {enabled && view === 'approvals' && reviews.currentData && (
        <section className="space-y-3">
          {!reviews.currentData.data.length && <p>No reviews waiting.</p>}
          {reviews.currentData.data.map((r) => (
            <ReviewCard key={r.id} row={r}>
              <details>
                <summary className="cursor-pointer underline">Objectives</summary>
                <Objectives userId={String(r.userId)} />
              </details>
              <form
                className="grid max-w-xl gap-3"
                onSubmit={submitter('/reviews/' + encodeURIComponent(r.id), ['rating'], 'PATCH')}
              >
                <RatingSelect name="rating" label="Rating" />
                <label>
                  Comments
                  <textarea
                    required
                    name="comments"
                    maxLength={4000}
                    rows={3}
                    className={selectStyle}
                  />
                </label>
                <Button type="submit" disabled={state.isLoading}>
                  Complete review
                </Button>
              </form>
            </ReviewCard>
          ))}
          {pages(reviews)}
        </section>
      )}

      {enabled && view === 'review-cycles' && (
        <section className="space-y-3">
          {manage && (
            <form className={form} onSubmit={submitter('/cycles')}>
              <label>
                Cycle name
                <Input required name="name" maxLength={120} />
              </label>
              <label>
                Starts
                <Input required type="date" name="startDate" />
              </label>
              <label>
                Ends
                <Input required type="date" name="endDate" />
              </label>
              <Button type="submit" disabled={state.isLoading}>
                Open cycle
              </Button>
            </form>
          )}
          {cycles.currentData && !cycles.currentData.data.length && <p>No review cycles.</p>}
          {cycles.currentData?.data.map((c) => (
            <article className={card} key={c.id}>
              <strong className="break-words">{String(c.name)}</strong>
              <p>
                {String(c.startDate)} – {String(c.endDate)} · {String(c.status)}
              </p>
              {manage && (
                <Button
                  variant="outline"
                  disabled={state.isLoading}
                  onClick={() =>
                    void send(
                      '/cycles/' + encodeURIComponent(c.id),
                      { status: c.status === 'OPEN' ? 'CLOSED' : 'OPEN' },
                      'PATCH',
                    )
                  }
                >
                  {c.status === 'OPEN' ? 'Close cycle' : 'Reopen cycle'}
                </Button>
              )}
            </article>
          ))}
        </section>
      )}
    </div>
  );
}
function ReviewCard({ row, children }: { row: Row; children?: ReactNode }) {
  return (
    <article className={card}>
      <strong className="break-words">
        {String(row.reviewNumber)} · {String(row.cycleName)} · {String(row.userName)}
      </strong>
      <p>{String(row.status)}</p>
      <p className="whitespace-pre-wrap break-words">{String(row.selfAssessment)}</p>
      <p>Self rating: {rated(row.selfRating)}</p>
      {row.status === 'COMPLETED' && (
        <>
          <p>
            Rating: {rated(row.rating)} · by {String(row.reviewerName)}
          </p>
          <p className="whitespace-pre-wrap break-words">{String(row.reviewerComments)}</p>
        </>
      )}
      {children}
    </article>
  );
}
