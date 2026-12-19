import { useState, type FormEvent } from 'react';
import { NavLink, useNavigate } from 'react-router-dom';
import { Button, Input, Card, CardContent } from '@/components/ui';
import { PageHeader } from '@/components/shared/PageHeader';
import { useAppSelector } from '@/store';
import { useLiveListQuery, useSaveLiveRecordMutation } from './api';

const labels: Record<string, string> = {
  dashboard: 'My leave',
  'my-leave': 'My leave',
  history: 'My history',
  new: 'Request leave',
  approvals: 'Pending approvals',
  requests: 'All requests',
  balances: 'Team balances',
  types: 'Leave types',
  holidays: 'Public holidays',
};
const selectStyle = 'block w-full rounded-md border bg-background p-2';
function useLeave(path: string, skip = false) {
  return useLiveListQuery({ service: 'leave', path }, { skip, refetchOnMountOrArgChange: true });
}
export default function LiveLeave({ view }: { view: string }) {
  const user = useAppSelector((s) => s.auth.user);
  const can = (grant: string) =>
    user?.roles.includes('SUPER_ADMIN') || user?.permissions.some((p) => p === '*' || p === grant);
  const manage = can('leave.manage');
  const links = [
    'dashboard',
    'new',
    'types',
    'holidays',
    ...(can('leave.approve') ? ['approvals', 'requests'] : []),
    ...(manage ? ['balances'] : []),
  ];
  const navigate = useNavigate();
  const [year, setYear] = useState(new Date().getUTCFullYear());
  const [page, setPage] = useState(1);
  const [message, setMessage] = useState('');
  const [save, state] = useSaveLiveRecordMutation();
  const personal = ['dashboard', 'history', 'my-leave'].includes(view);
  const enabled = personal || links.includes(view);
  const team = view === 'balances';
  const request = view === 'new';
  const policy = view === 'types' || view === 'holidays';
  const types = useLeave('/leave-types', !enabled || !(request || team || view === 'types'));
  const holidays = useLeave('/public-holidays', view !== 'holidays');
  const balances = useLeave(
    '/leave-balances' + (team ? '' : '/me') + '?year=' + year,
    !enabled || !(team || personal || request),
  );
  const list = useLeave(
    '/leave-requests' +
      (personal ? '/me' : view === 'approvals' ? '/pending-approvals' : '') +
      '?page=' +
      page,
    !enabled || !(personal || view === 'requests' || view === 'approvals'),
  );
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const body: Record<string, unknown> = Object.fromEntries(new FormData(form));
    const id = body.id;
    delete body.id;
    if (team) {
      body.year = year;
      body.daysToAdjust = Number(body.daysToAdjust);
    }
    if (view === 'types') {
      body.maxDays = Number(body.maxDays);
      body.paid = body.paid === 'true';
    }
    setMessage('');
    const result = await save({
      service: 'leave',
      path: id
        ? '/leave-requests/' + encodeURIComponent(String(id)) + '/status'
        : request
          ? '/leave-requests'
          : team
            ? '/leave-balances/adjust'
            : view === 'types'
              ? '/leave-types'
              : '/public-holidays',
      method: id ? 'PATCH' : 'POST',
      body,
    });
    if (result.error) {
      const detail =
        'data' in result.error ? (result.error.data as { message?: string })?.message : null;
      setMessage(String(detail || 'Could not save. Check your input and refresh before retrying.'));
      return;
    }
    if (request) navigate('/leave/dashboard');
    else {
      form.reset();
      setMessage('Saved');
      if (id) setPage(1);
    }
  }
  return (
    <div className="space-y-5">
      <PageHeader
        breadcrumbs={[{ label: 'Dashboard', path: '/dashboard' }, { label: 'Leave' }]}
        title={labels[view] || 'Leave management'}
      />
      <nav className="flex flex-wrap gap-2">
        {links.map((key) => (
          <NavLink
            key={key}
            to={'/leave/' + key}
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
      {[types, holidays, list, balances].some((q) => q.isError) && (
        <p role="alert">Unable to load leave records. Refresh to retry.</p>
      )}
      {[types, holidays, list, balances].some((q) => q.isFetching) && <p role="status">Loading…</p>}
      {message && <p role="status">{message}</p>}
      {enabled && (team || personal || request) && (
        <Card>
          <CardContent className="space-y-3 pt-5">
            <label>
              Balance year
              <Input
                className="max-w-32"
                type="number"
                key={year}
                defaultValue={year}
                min="2000"
                max="9999"
                onBlur={(e) => {
                  if (e.target.value && e.target.validity.valid) setYear(Number(e.target.value));
                }}
              />
            </label>
            {balances.currentData?.data.map((b) => (
              <div key={b.id} className="flex flex-wrap justify-between gap-2 border-t py-3">
                <strong>
                  {team && String(b.userId) + ' · '}
                  {String((b.leaveType as { name: string }).name)}
                </strong>
                <span>
                  {String(b.availableDays)} available · {String(b.pendingDays)} pending ·{' '}
                  {String(b.usedDays)} used of {String(b.totalDays)} days
                </span>
              </div>
            ))}
            {balances.currentData?.data.length === 0 && <p>No balances for this year.</p>}
          </CardContent>
        </Card>
      )}
      {policy &&
        (holidays.data ?? types.data)?.data.map((t) => (
          <p key={String(t.date ?? t.id)}>
            {String(t.name)} · {String(t.date ?? t.maxDays + ' days per year')}
          </p>
        ))}
      {enabled && (request || ((team || policy) && manage)) && (
        <form className="grid max-w-xl gap-4 rounded-xl border bg-card p-5" onSubmit={submit}>
          {(team || request) && (
            <label>
              Leave type
              <select className={selectStyle} name="leaveTypeId" required>
                {types.data?.data.map((t) => (
                  <option key={t.id} value={t.id}>
                    {String(t.name)}
                  </option>
                ))}
              </select>
            </label>
          )}
          {request && (
            <>
              <p>
                Weekdays only, excluding public holidays. Use one date for half days and separate
                requests for different years.
              </p>
              <label>
                Start date
                <Input
                  required
                  type="date"
                  name="startDate"
                  onChange={(e) => {
                    if (e.target.value) setYear(Number(e.target.value.slice(0, 4)));
                  }}
                />
              </label>
              <label>
                End date
                <Input required type="date" name="endDate" />
              </label>
              <label>
                Duration
                <select name="duration" className={selectStyle}>
                  <option>Full Day</option>
                  <option>Half Day (AM)</option>
                  <option>Half Day (PM)</option>
                </select>
              </label>
            </>
          )}
          {team && (
            <>
              <label>
                User ID
                <Input required name="userId" />
              </label>
              <label>
                Adjustment in days for {year}
                <Input type="number" step="0.5" required name="daysToAdjust" />
              </label>
            </>
          )}
          {(team || request) && (
            <label>
              Reason
              <Input required={team} name="reason" maxLength={1000} />
            </label>
          )}
          {policy && (
            <label>
              Name
              <Input required name="name" />
            </label>
          )}
          {view === 'types' && (
            <>
              <label>
                Code
                <Input required name="code" />
              </label>
              <label>
                Annual days
                <Input required type="number" name="maxDays" min="0" max="366" />
              </label>
              <label>
                Pay
                <select className={selectStyle} name="paid">
                  <option value="true">Paid</option>
                  <option value="false">Unpaid</option>
                </select>
              </label>
            </>
          )}
          {view === 'holidays' && (
            <label>
              Date
              <Input required type="date" name="date" />
            </label>
          )}
          <Button
            type="submit"
            disabled={state.isLoading || ((request || team) && !types.data?.data.length)}
          >
            {request
              ? 'Submit request'
              : team
                ? 'Adjust balance'
                : view === 'types'
                  ? 'Add leave type'
                  : 'Add holiday'}
          </Button>
        </form>
      )}
      {list.currentData && (
        <>
          {!list.currentData.data.length && <p>No leave requests.</p>}
          {list.currentData.data.map((r) => (
            <article className="space-y-2 rounded-xl border bg-card p-5" key={r.id}>
              <strong>
                {String(r.employeeName)} · {String(r.leaveTypeName)} · {String(r.totalDays)} days
              </strong>
              <p>
                {String(r.startDate)} – {String(r.endDate)} · {String(r.duration)}
              </p>
              <p>{String(r.status)}</p>
              <p className="break-words">{String(r.reason ?? '')}</p>
              <p>{String(r.comments ?? '')}</p>
              {r.status === 'PENDING_APPROVAL' && (personal || view === 'approvals') && (
                <details>
                  <summary className="cursor-pointer underline">
                    {personal ? 'Cancel request' : 'Review request'}
                  </summary>
                  <form className="mt-3 flex flex-wrap gap-3" onSubmit={submit}>
                    <input type="hidden" name="id" value={r.id} />
                    {personal ? (
                      <input type="hidden" name="status" value="CANCELLED" />
                    ) : (
                      <>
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
                          placeholder="Optional comments"
                          name="comments"
                          maxLength={500}
                        />
                      </>
                    )}
                    <Button disabled={state.isLoading} type="submit">
                      {personal ? 'Confirm cancellation' : 'Confirm decision'}
                    </Button>
                  </form>
                </details>
              )}
            </article>
          ))}
          <div className="flex gap-3">
            <Button disabled={page === 1} onClick={() => setPage(page - 1)}>
              Previous
            </Button>
            <Button
              disabled={page >= (list.currentData.meta?.totalPages ?? 1)}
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
