import { useState, type FormEvent } from 'react';
import { NavLink } from 'react-router-dom';
import { Button, Input } from '@/components/ui';
import { PageHeader } from '@/components/shared/PageHeader';
import { useAppSelector } from '@/store';
import { useLiveListQuery, useSaveLiveRecordMutation, type Row } from './api';

const labels: Record<string, string> = {
  dashboard: 'My learning',
  'my-learning': 'My learning',
  history: 'My learning',
  catalog: 'Course catalog',
  courses: 'Manage courses',
  enrollments: 'All enrolments',
};
const personalViews = ['dashboard', 'my-learning', 'history'];
const selectStyle = 'block w-full rounded-md border bg-background p-2';
function errorText(error: unknown) {
  const data = (error as { data?: { message?: unknown } })?.data;
  return typeof data?.message === 'string'
    ? data.message
    : 'Could not save. Refresh and try again.';
}
export default function LiveTraining({ view }: { view: string }) {
  const user = useAppSelector((s) => s.auth.user);
  const manage =
    !!user?.roles.includes('SUPER_ADMIN') ||
    !!user?.permissions.some((p) => p === '*' || p === 'training.manage');
  const links = ['dashboard', 'catalog', ...(manage ? ['courses', 'enrollments'] : [])];
  const personal = personalViews.includes(view);
  const enabled = personal || links.includes(view);
  const courseView = view === 'catalog' || view === 'courses';
  const [page, setPage] = useState(1);
  const [message, setMessage] = useState('');
  const [save, state] = useSaveLiveRecordMutation();
  const courses = useLiveListQuery(
    {
      service: 'training',
      path: '/courses?page=' + page + (view === 'courses' ? '&status=ALL' : ''),
    },
    { skip: !enabled || !courseView, refetchOnMountOrArgChange: true },
  );
  const enrollments = useLiveListQuery(
    { service: 'training', path: '/enrollments' + (personal ? '/me' : '') + '?page=' + page },
    { skip: !enabled || courseView, refetchOnMountOrArgChange: true },
  );
  const active = courseView ? courses : enrollments;
  async function send(path: string, body: Record<string, unknown>, method: 'POST' | 'PATCH') {
    setMessage('');
    const result = await save({ service: 'training', path, method, body });
    setMessage(result.error ? errorText(result.error) : 'Saved');
    return !result.error;
  }
  async function createCourse(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = Object.fromEntries(new FormData(form));
    const ok = await send(
      '/courses',
      { ...data, capacity: Number(data.capacity), durationDays: Number(data.durationDays) },
      'POST',
    );
    if (ok) form.reset();
  }
  const status = (row: Row, body: Record<string, unknown>) =>
    send('/enrollments/' + encodeURIComponent(row.id) + '/status', body, 'PATCH');
  return (
    <div className="space-y-5">
      <PageHeader
        breadcrumbs={[{ label: 'Dashboard', path: '/dashboard' }, { label: 'Training' }]}
        title={labels[view] || 'Training'}
      />
      <nav className="flex flex-wrap gap-2">
        {links.map((key) => (
          <NavLink
            key={key}
            to={'/training/' + key}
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
      {active.isError && <p role="alert">Unable to load training records. Refresh to retry.</p>}
      {active.isFetching && <p role="status">Loading…</p>}
      {message && <p role="status">{message}</p>}
      {enabled && view === 'courses' && (
        <form className="grid max-w-xl gap-4 rounded-xl border bg-card p-5" onSubmit={createCourse}>
          <label>
            Course code
            <Input required name="code" maxLength={32} pattern="[A-Za-z0-9_\-]+" />
          </label>
          <label>
            Title
            <Input required name="title" maxLength={160} />
          </label>
          <label>
            Category
            <Input name="category" maxLength={80} placeholder="General" />
          </label>
          <label>
            Delivery mode
            <select className={selectStyle} name="deliveryMode">
              <option>Classroom</option>
              <option>Online</option>
              <option>Blended</option>
              <option>Field</option>
            </select>
          </label>
          <label>
            Duration in days
            <Input required type="number" name="durationDays" min="1" max="365" defaultValue="1" />
          </label>
          <label>
            Seats
            <Input required type="number" name="capacity" min="1" max="1000" />
          </label>
          <label>
            Description
            <Input name="description" maxLength={1000} />
          </label>
          <Button type="submit" disabled={state.isLoading}>
            Add course
          </Button>
        </form>
      )}
      {active.currentData && (
        <>
          {!active.currentData.data.length && (
            <p>{courseView ? 'No courses available.' : 'No enrolments.'}</p>
          )}
          {courseView
            ? active.currentData.data.map((c) => {
                const full = Number(c.enrolledCount) >= Number(c.capacity);
                return (
                  <article className="space-y-2 rounded-xl border bg-card p-5" key={c.id}>
                    <strong className="break-words">
                      {String(c.code)} · {String(c.title)}
                    </strong>
                    <p>
                      {String(c.category)} · {String(c.deliveryMode)} · {String(c.durationDays)}{' '}
                      day(s) · {String(c.enrolledCount)} of {String(c.capacity)} seats taken
                    </p>
                    {c.description ? <p className="break-words">{String(c.description)}</p> : null}
                    {view === 'courses' ? (
                      <div className="flex flex-wrap items-center gap-3">
                        <span>{String(c.status)}</span>
                        <Button
                          variant="outline"
                          disabled={state.isLoading}
                          onClick={() =>
                            void send(
                              '/courses/' + encodeURIComponent(c.id),
                              { status: c.status === 'ACTIVE' ? 'ARCHIVED' : 'ACTIVE' },
                              'PATCH',
                            )
                          }
                        >
                          {c.status === 'ACTIVE' ? 'Archive course' : 'Reopen course'}
                        </Button>
                      </div>
                    ) : (
                      <Button
                        disabled={state.isLoading || full}
                        onClick={() => void send('/enrollments', { courseId: c.id }, 'POST')}
                      >
                        {full ? 'Course full' : 'Enrol'}
                      </Button>
                    )}
                  </article>
                );
              })
            : active.currentData.data.map((e) => (
                <article className="space-y-2 rounded-xl border bg-card p-5" key={e.id}>
                  <strong className="break-words">
                    {!personal && String(e.userName) + ' · '}
                    {String(e.courseCode)} · {String(e.courseTitle)}
                  </strong>
                  <p>
                    {String(e.status)} · enrolled{' '}
                    {new Date(String(e.enrolledAt)).toLocaleDateString()}
                    {e.completedAt
                      ? ' · completed ' + new Date(String(e.completedAt)).toLocaleDateString()
                      : ''}
                    {e.score !== null && e.score !== undefined ? ' · score ' + String(e.score) : ''}
                  </p>
                  {e.status === 'ENROLLED' && personal && (
                    <Button
                      variant="outline"
                      disabled={state.isLoading}
                      onClick={() => {
                        if (window.confirm('Withdraw from this course?'))
                          void status(e, { status: 'WITHDRAWN' });
                      }}
                    >
                      Withdraw
                    </Button>
                  )}
                  {e.status === 'ENROLLED' && !personal && e.userId !== user?.id && (
                    <form
                      className="flex flex-wrap gap-3"
                      onSubmit={(event) => {
                        event.preventDefault();
                        const score = String(new FormData(event.currentTarget).get('score'));
                        void status(e, {
                          status: 'COMPLETED',
                          ...(score ? { score: Number(score) } : {}),
                        });
                      }}
                    >
                      <Input
                        aria-label="Score"
                        placeholder="Optional score"
                        name="score"
                        type="number"
                        min="0"
                        max="100"
                        className="max-w-40"
                      />
                      <Button type="submit" disabled={state.isLoading}>
                        Mark completed
                      </Button>
                    </form>
                  )}
                </article>
              ))}
          <div className="flex gap-3">
            <Button disabled={page === 1} onClick={() => setPage(page - 1)}>
              Previous
            </Button>
            <Button
              disabled={page >= (active.currentData.meta?.totalPages ?? 1)}
              onClick={() => setPage(page + 1)}
            >
              Next
            </Button>
          </div>
        </>
      )}
    </div>
  );
}
