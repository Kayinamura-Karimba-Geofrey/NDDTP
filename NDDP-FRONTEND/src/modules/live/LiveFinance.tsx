import { useState } from 'react';
import { NavLink } from 'react-router-dom';
import { Button, Input } from '@/components/ui';
import { PageHeader } from '@/components/shared/PageHeader';
import { useAppSelector } from '@/store';
import { useLiveListQuery, useSaveLiveRecordMutation, type Row } from './api';

const labels: Record<string, string> = {
  dashboard: 'Accounts payable',
  invoices: 'Invoices',
  approvals: 'Invoice approvals',
  payments: 'Payments',
  'budget-monitoring': 'Budgets',
  'cost-centers': 'Cost centres',
};
const selectStyle = 'block w-full rounded-md border bg-background p-2';
const card = 'space-y-2 rounded-xl border bg-card p-5';
const rwf = (value: unknown) => 'RWF ' + Number(value).toLocaleString();
// Fiscal years run 1 July to 30 June and are named by the year they start.
const today = new Date().toISOString().slice(0, 10);
const currentYear = Number(today.slice(0, 4)) - (Number(today.slice(5, 7)) < 7 ? 1 : 0);
const yearLabel = (year: number) => year + '/' + String((year + 1) % 100).padStart(2, '0');
function errorText(error: unknown) {
  const data = (error as { data?: { message?: unknown } })?.data;
  return typeof data?.message === 'string'
    ? data.message
    : 'Could not save. Refresh and try again.';
}
function formBody(target: HTMLFormElement, numbers: string[] = []) {
  const body: Record<string, unknown> = Object.fromEntries(new FormData(target));
  for (const key of Object.keys(body)) if (body[key] === '') delete body[key];
  for (const key of numbers) if (key in body) body[key] = Number(body[key]);
  return body;
}
function Invoice({ row }: { row: Row }) {
  return (
    <>
      <strong className="break-words">
        {String(row.reference)} · {String(row.supplierName)} · {rwf(row.amount)}
      </strong>
      <p>
        {String(row.status)} · {String(row.match)} · supplier invoice {String(row.invoiceNumber)} of{' '}
        {String(row.invoiceDate).slice(0, 10)}
      </p>
      {row.costCentreCode ? <p>Charged to {String(row.costCentreCode)}</p> : null}
      <p>
        {String(row.quantity)} {String(row.unit)} {String(row.description)} at {rwf(row.unitPrice)}{' '}
        (order {String(row.orderReference)} at {rwf(row.orderPrice)})
      </p>
      <p>
        Recorded by {String(row.recordedByName)}
        {row.approvedByName ? ' · decided by ' + String(row.approvedByName) : ''}
        {row.paidByName
          ? ` · paid by ${String(row.paidByName)} (${String(row.paymentReference)})`
          : ''}
      </p>
      {row.comments ? <p className="break-words">Comments: {String(row.comments)}</p> : null}
    </>
  );
}
export default function LiveFinance({ view }: { view: string }) {
  const user = useAppSelector((s) => s.auth.user);
  const can = (grant: string) =>
    !!user?.roles.includes('SUPER_ADMIN') ||
    !!user?.permissions.some((p) => p === '*' || p === grant);
  const manage = can('finance.manage');
  const links = [
    ...(manage ? ['dashboard', 'invoices', 'budget-monitoring', 'cost-centers'] : []),
    ...(can('finance.approve') ? ['approvals'] : []),
    ...(can('finance.pay') ? ['payments'] : []),
  ];
  const enabled = links.includes(view);
  const [page, setPage] = useState(1);
  const [status, setStatus] = useState('');
  const [year, setYear] = useState(currentYear);
  const approve = can('finance.approve');
  const [message, setMessage] = useState('');
  const [save, state] = useSaveLiveRecordMutation();
  const options = { refetchOnMountOrArgChange: true };
  const invoiceViews = ['invoices', 'approvals', 'payments'];
  const listPath =
    view === 'approvals'
      ? '/invoices/pending?page=' + page
      : view === 'payments'
        ? '/invoices/payable?page=' + page
        : '/invoices?page=' + page + (status ? '&status=' + status : '');
  const invoices = useLiveListQuery(
    { service: 'finance', path: listPath },
    { ...options, skip: !enabled || !invoiceViews.includes(view) },
  );
  const billable = useLiveListQuery(
    { service: 'finance', path: '/billable-orders' },
    { ...options, skip: !enabled || view !== 'invoices' },
  );
  const summary = useLiveListQuery(
    { service: 'finance', path: '/summary' },
    { ...options, skip: !enabled || view !== 'dashboard' },
  );
  const centres = useLiveListQuery(
    { service: 'finance', path: '/cost-centres' },
    {
      ...options,
      skip: !enabled || !['invoices', 'cost-centers', 'budget-monitoring'].includes(view),
    },
  );
  const budgets = useLiveListQuery(
    { service: 'finance', path: '/budgets?fiscalYear=' + year },
    { ...options, skip: !enabled || view !== 'budget-monitoring' },
  );
  const open = centres.currentData?.data.filter((c) => c.active) ?? [];
  const queries = [invoices, billable, summary, centres, budgets];
  async function send(
    path: string,
    body: Record<string, unknown>,
    method: 'POST' | 'PATCH' | 'PUT',
  ) {
    setMessage('');
    const result = await save({ service: 'finance', path, method, body });
    setMessage(result.error ? errorText(result.error) : 'Saved');
    return !result.error;
  }
  const totals = summary.currentData as unknown as
    | { byStatus: { status: string; count: number; amount: number }[]; exceptions: number }
    | undefined;
  return (
    <div className="space-y-5">
      <PageHeader
        breadcrumbs={[{ label: 'Dashboard', path: '/dashboard' }, { label: 'Finance' }]}
        title={labels[view] || 'Finance'}
      />
      <nav className="flex flex-wrap gap-2">
        {links.map((key) => (
          <NavLink
            key={key}
            to={'/finance/' + key}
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
        <p role="alert">Unable to load finance records. Refresh to retry.</p>
      )}
      {queries.some((q) => q.isFetching) && <p role="status">Loading…</p>}
      {message && <p role="status">{message}</p>}

      {enabled && view === 'dashboard' && totals && (
        <section className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {['RECORDED', 'APPROVED', 'PAID', 'REJECTED'].map((key) => {
            const item = totals.byStatus.find((s) => s.status === key);
            return (
              <article className={card} key={key}>
                <strong>{key}</strong>
                <p>
                  {item?.count ?? 0} invoices · {rwf(item?.amount ?? 0)}
                </p>
              </article>
            );
          })}
          <p>{totals.exceptions} recorded invoices have a price exception.</p>
        </section>
      )}

      {enabled && view === 'invoices' && (
        <form
          className="grid max-w-xl gap-4 rounded-xl border bg-card p-5"
          onSubmit={async (event) => {
            event.preventDefault();
            const target = event.currentTarget;
            if (await send('/invoices', formBody(target, ['quantity', 'unitPrice']), 'POST'))
              target.reset();
          }}
        >
          <strong>Record a supplier invoice</strong>
          <label>
            Purchase order
            <select required name="orderId" className={selectStyle}>
              {billable.currentData?.data.map((o) => (
                <option key={o.id} value={o.id}>
                  {String(o.reference)} · {String(o.supplierCode)} · {String(o.description)} ·{' '}
                  {String(o.uninvoiced)} {String(o.unit)} to invoice at {rwf(o.unitPrice)}
                </option>
              ))}
            </select>
          </label>
          {billable.currentData && !billable.currentData.data.length && (
            <p>No delivered goods are waiting for an invoice.</p>
          )}
          <label>
            Cost centre
            <select required name="costCentreId" className={selectStyle}>
              {open.map((c) => (
                <option key={c.id} value={c.id}>
                  {String(c.code)} · {String(c.name)}
                </option>
              ))}
            </select>
          </label>
          <label>
            Supplier invoice number
            <Input required name="invoiceNumber" maxLength={64} />
          </label>
          <label>
            Invoice date
            <Input required type="date" name="invoiceDate" />
          </label>
          <label>
            Quantity
            <Input required type="number" name="quantity" min="1" step="1" />
          </label>
          <label>
            Unit price (RWF)
            <Input required type="number" name="unitPrice" min="0" step="1" />
          </label>
          <Button
            type="submit"
            disabled={state.isLoading || !billable.currentData?.data.length || !open.length}
          >
            Record invoice
          </Button>
        </form>
      )}
      {enabled && view === 'invoices' && (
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
            {['RECORDED', 'APPROVED', 'PAID', 'REJECTED'].map((s) => (
              <option key={s}>{s}</option>
            ))}
          </select>
        </label>
      )}

      {enabled && view === 'cost-centers' && approve && (
        <form
          className="grid max-w-xl gap-4 rounded-xl border bg-card p-5"
          onSubmit={async (event) => {
            event.preventDefault();
            const target = event.currentTarget;
            if (await send('/cost-centres', formBody(target), 'POST')) target.reset();
          }}
        >
          <strong>Add a cost centre</strong>
          <label>
            Code
            <Input required name="code" maxLength={20} pattern="[A-Za-z0-9\-]{2,20}" />
          </label>
          <label>
            Name
            <Input required name="name" maxLength={200} />
          </label>
          <Button type="submit" disabled={state.isLoading}>
            Add cost centre
          </Button>
        </form>
      )}
      {enabled && view === 'cost-centers' && centres.currentData && (
        <section className="space-y-3">
          {!centres.currentData.data.length && <p>No cost centres.</p>}
          {centres.currentData.data.map((c) => (
            <article className={card} key={c.id}>
              <strong>
                {String(c.code)} · {String(c.name)}
              </strong>
              <p>{c.active ? 'Open' : 'Closed to new invoices'}</p>
              {approve && (
                <Button
                  disabled={state.isLoading}
                  onClick={() =>
                    void send(
                      '/cost-centres/' + encodeURIComponent(c.id),
                      { active: !c.active },
                      'PATCH',
                    )
                  }
                >
                  {c.active ? 'Close' : 'Reopen'} {String(c.code)}
                </Button>
              )}
            </article>
          ))}
        </section>
      )}

      {enabled && view === 'budget-monitoring' && (
        <label className="block max-w-xs">
          Fiscal year
          <select
            className={selectStyle}
            value={year}
            onChange={(e) => setYear(Number(e.target.value))}
          >
            {[currentYear + 1, currentYear, currentYear - 1, currentYear - 2].map((y) => (
              <option key={y} value={y}>
                {yearLabel(y)}
              </option>
            ))}
          </select>
        </label>
      )}
      {enabled && view === 'budget-monitoring' && approve && (
        <form
          className="grid max-w-xl gap-4 rounded-xl border bg-card p-5"
          onSubmit={(event) => {
            event.preventDefault();
            void send(
              '/budgets',
              { ...formBody(event.currentTarget, ['amount']), fiscalYear: year },
              'PUT',
            );
          }}
        >
          <strong>Set a budget for {yearLabel(year)}</strong>
          <label>
            Cost centre
            <select required name="costCentreId" className={selectStyle}>
              {centres.currentData?.data.map((c) => (
                <option key={c.id} value={c.id}>
                  {String(c.code)} · {String(c.name)}
                </option>
              ))}
            </select>
          </label>
          <label>
            Amount (RWF)
            <Input required type="number" name="amount" min="0" step="1" />
          </label>
          <Button type="submit" disabled={state.isLoading || !centres.currentData?.data.length}>
            Save budget
          </Button>
        </form>
      )}
      {enabled && view === 'budget-monitoring' && budgets.currentData && (
        <section className="grid gap-4 sm:grid-cols-2">
          {!budgets.currentData.data.length && <p>No cost centres.</p>}
          {budgets.currentData.data.map((b) => (
            <article className={card} key={String(b.costCentreId)}>
              <strong>
                {String(b.code)} · {String(b.name)}
              </strong>
              {b.amount === null ? (
                <p>No budget for {yearLabel(year)}</p>
              ) : (
                <>
                  <p>Budget {rwf(b.amount)}</p>
                  <p>
                    Reserved {rwf(b.committed)} · spent {rwf(b.spent)}
                  </p>
                  <p>Available {rwf(b.available)}</p>
                </>
              )}
            </article>
          ))}
        </section>
      )}

      {enabled && invoiceViews.includes(view) && invoices.currentData && (
        <section className="space-y-3">
          {!invoices.currentData.data.length && <p>No invoices.</p>}
          {invoices.currentData.data.map((row) => (
            <article className={card} key={row.id}>
              <Invoice row={row} />
              {view === 'approvals' && (
                <form
                  className="grid max-w-xl gap-3"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void send(
                      '/invoices/' + encodeURIComponent(row.id),
                      formBody(event.currentTarget),
                      'PATCH',
                    );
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
                    required={row.match === 'EXCEPTION'}
                    placeholder={
                      row.match === 'EXCEPTION' ? 'Why the price differs (required)' : 'Comments'
                    }
                  />
                  <Button type="submit" disabled={state.isLoading}>
                    Confirm decision
                  </Button>
                </form>
              )}
              {view === 'payments' && (
                <form
                  className="flex flex-wrap gap-2"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void send(
                      '/invoices/' + encodeURIComponent(row.id),
                      { ...formBody(event.currentTarget), status: 'PAID' },
                      'PATCH',
                    );
                  }}
                >
                  <Input
                    required
                    aria-label="Payment reference"
                    name="paymentReference"
                    maxLength={64}
                    placeholder="Payment reference"
                  />
                  <Button type="submit" disabled={state.isLoading}>
                    Record payment
                  </Button>
                </form>
              )}
            </article>
          ))}
        </section>
      )}
      {enabled && invoiceViews.includes(view) && (
        <div className="flex gap-3">
          <Button disabled={page === 1} onClick={() => setPage(page - 1)}>
            Previous
          </Button>
          <Button
            disabled={page >= (invoices.currentData?.meta?.totalPages ?? 1)}
            onClick={() => setPage(page + 1)}
          >
            Next
          </Button>
        </div>
      )}
    </div>
  );
}
