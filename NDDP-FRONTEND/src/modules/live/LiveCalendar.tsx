import { useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { Button, Input } from '@/components/ui';
import { PageHeader } from '@/components/shared/PageHeader';
import { useLiveListQuery, useCalendarEventQuery, useSaveLiveRecordMutation } from './api';

function local(value: unknown) {
  if (!value) return '';
  const date = new Date(String(value));
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}
const agenda = '/calendar/my-events';
export default function LiveCalendar({ view }: { view: string }) {
  const { id } = useParams();
  const navigate = useNavigate();
  const [page, setPage] = useState(1);
  const [message, setMessage] = useState('');
  const list = ['dashboard', 'view', 'events', 'my-events'].includes(view);
  const events = useLiveListQuery(
    { service: 'calendar', path: '/events?page=' + page },
    { skip: !list, refetchOnMountOrArgChange: true },
  );
  const detail = useCalendarEventQuery(id ?? '', { skip: !id, refetchOnMountOrArgChange: true });
  const row = detail.currentData;
  const [save, state] = useSaveLiveRecordMutation();
  async function persist(body: Record<string, unknown>) {
    const result = await save({
      service: 'calendar',
      path: id ? '/events/' + encodeURIComponent(id) : '/events',
      method: id ? 'PATCH' : 'POST',
      body,
    });
    if (result.error) setMessage('Unable to save. Refresh the page and try again.');
    else navigate(agenda);
  }
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const data = new FormData(e.currentTarget);
    const title = String(data.get('title')).trim();
    const startAt = new Date(String(data.get('startAt')));
    const endAt = new Date(String(data.get('endAt')));
    if (!title) return setMessage('Enter an event title.');
    if (!(endAt > startAt)) return setMessage('End must follow start.');
    void persist({ title, startAt: startAt.toISOString(), endAt: endAt.toISOString() });
  }
  return (
    <div className="space-y-5">
      <PageHeader
        title="My calendar"
        breadcrumbs={[{ label: 'Dashboard', path: '/dashboard' }, { label: 'Calendar' }]}
      />
      <nav className="flex gap-5 text-primary underline">
        <Link to={agenda}>My events</Link>
        <Link to="/calendar/events/new">New event</Link>
      </nav>
      <p className="text-sm text-muted-foreground">
        Private events · Times shown in {Intl.DateTimeFormat().resolvedOptions().timeZone}
      </p>
      {message && <p role="alert">{message}</p>}
      {events.isError || detail.isError ? (
        <p role="alert">Calendar data unavailable. Check the link or refresh.</p>
      ) : events.isFetching || detail.isFetching ? (
        <p role="status">Loading…</p>
      ) : list ? (
        <>
          {events.currentData?.data.map((event) => (
            <Link
              className="block rounded-xl border bg-card p-4 hover:border-primary"
              key={event.id}
              to={'/calendar/events/' + event.id}
            >
              <strong className="break-words">{String(event.title)}</strong>
              <p>
                {new Date(String(event.startAt)).toLocaleString()} –{' '}
                {new Date(String(event.endAt)).toLocaleString()}
              </p>
            </Link>
          ))}
          {!events.currentData?.data.length && <p>No events scheduled.</p>}
          <div className="flex gap-3">
            <Button disabled={page === 1} onClick={() => setPage(page - 1)}>
              Previous
            </Button>
            <Button
              disabled={page >= (events.currentData?.meta?.totalPages ?? 1)}
              onClick={() => setPage(page + 1)}
            >
              Next
            </Button>
          </div>
        </>
      ) : view === 'events/new' || row ? (
        <form
          key={id}
          onSubmit={submit}
          className="grid max-w-xl gap-4 rounded-xl border bg-card p-5"
        >
          <label>
            Event title
            <Input name="title" required maxLength={160} defaultValue={String(row?.title ?? '')} />
          </label>
          <label>
            Starts
            <Input
              name="startAt"
              type="datetime-local"
              required
              defaultValue={local(row?.startAt)}
            />
          </label>
          <label>
            Ends
            <Input name="endAt" type="datetime-local" required defaultValue={local(row?.endAt)} />
          </label>
          <Button disabled={state.isLoading} type="submit">
            Save event
          </Button>
          {id && (
            <Button
              type="button"
              variant="outline"
              disabled={state.isLoading}
              onClick={() => {
                if (window.confirm('Cancel this event?')) void persist({ cancelled: true });
              }}
            >
              Cancel event
            </Button>
          )}
        </form>
      ) : (
        <p>This feature is unavailable in the live calendar.</p>
      )}
    </div>
  );
}
