import { useState, type FormEvent } from 'react';
import { NavLink } from 'react-router-dom';
import { Button, Input } from '@/components/ui';
import { PageHeader } from '@/components/shared/PageHeader';
import { useAppSelector } from '@/store';
import { useLiveListQuery, useSaveLiveRecordMutation, type Row } from './api';
import { LazyDetails } from './LazyDetails';

const labels: Record<string, string> = {
  dashboard: 'My requisitions',
  requisitions: 'Requisitions',
  approvals: 'Requisition approvals',
  orders: 'Purchase orders',
  receipts: 'Goods receipt',
  suppliers: 'Suppliers',
};
const selectStyle = 'block w-full rounded-md border bg-background p-2';
const card = 'space-y-2 rounded-xl border bg-card p-5';
const form = 'grid max-w-xl gap-4 rounded-xl border bg-card p-5';
const rwf = (value: unknown) => 'RWF ' + Number(value).toLocaleString();
type Send = (
  path: string,
  body: Record<string, unknown>,
  method: 'POST' | 'PATCH',
) => Promise<boolean>;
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
function OrderForm({ requisition, send, busy }: { requisition: Row; send: Send; busy: boolean }) {
  const suppliers = useLiveListQuery(
    { service: 'procurement', path: '/suppliers' },
    { refetchOnMountOrArgChange: true },
  );
  return (
    <form
      className="grid max-w-xl gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        void send(
          '/orders',
          { ...formBody(event.currentTarget, ['unitPrice']), requisitionId: requisition.id },
          'POST',
        );
      }}
    >
      <label>
        Supplier
        <select required name="supplierId" className={selectStyle}>
          {suppliers.currentData?.data.map((s) => (
            <option key={s.id} value={s.id}>
              {String(s.code)} · {String(s.name)}
            </option>
          ))}
        </select>
      </label>
      <label>
        Agreed unit price (RWF)
        <Input
          required
          type="number"
          name="unitPrice"
          min="0"
          step="1"
          defaultValue={String(requisition.estimatedPrice)}
        />
      </label>
      <Button type="submit" disabled={busy}>
        Issue purchase order
      </Button>
    </form>
  );
}
function ReceiveForm({ order, send, busy }: { order: Row; send: Send; busy: boolean }) {
  const stock = !!order.itemId;
  const warehouses = useLiveListQuery(
    { service: 'inventory', path: '/warehouses' },
    { refetchOnMountOrArgChange: true, skip: !stock },
  );
  const outstanding = Number(order.quantity) - Number(order.received);
  return (
    <form
      className="grid max-w-xl gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        void send(
          '/orders/' + encodeURIComponent(order.id) + '/receipts',
          formBody(event.currentTarget, ['quantity']),
          'POST',
        );
      }}
    >
      <label>
        Quantity received
        <Input
          required
          type="number"
          name="quantity"
          min="1"
          max={String(outstanding)}
          step="1"
          defaultValue={String(outstanding)}
        />
      </label>
      {stock && (
        <label>
          Into warehouse
          <select required name="warehouseId" className={selectStyle}>
            {warehouses.currentData?.data.map((w) => (
              <option key={w.id} value={w.id}>
                {String(w.code)} · {String(w.name)}
              </option>
            ))}
          </select>
        </label>
      )}
      <Input aria-label="Delivery note" name="note" maxLength={1000} placeholder="Delivery note" />
      <Button type="submit" disabled={busy}>
        Record delivery
      </Button>
    </form>
  );
}
export default function LiveProcurement({ view }: { view: string }) {
  const user = useAppSelector((s) => s.auth.user);
  const can = (grant: string) =>
    !!user?.roles.includes('SUPER_ADMIN') ||
    !!user?.permissions.some((p) => p === '*' || p === grant);
  const manage = can('procurement.manage');
  const approve = can('procurement.approve');
  const receive = can('procurement.receive');
  const links = [
    'dashboard',
    ...(approve ? ['approvals'] : []),
    ...(manage ? ['requisitions', 'orders', 'suppliers'] : []),
    ...(receive ? ['receipts'] : []),
  ];
  const personal = view === 'dashboard' || (view === 'requisitions' && !manage);
  const enabled = personal || links.includes(view);
  const [page, setPage] = useState(1);
  const [status, setStatus] = useState('');
  const [stockItem, setStockItem] = useState(true);
  const [message, setMessage] = useState('');
  const [save, state] = useSaveLiveRecordMutation();
  const options = { refetchOnMountOrArgChange: true };
  const requisitionPath = personal
    ? '/requisitions/me?page=' + page
    : view === 'approvals'
      ? '/requisitions/pending?page=' + page
      : '/requisitions?page=' + page + (status ? '&status=' + status : '');
  const showRequisitions = personal || view === 'approvals' || view === 'requisitions';
  const requisitions = useLiveListQuery(
    { service: 'procurement', path: requisitionPath },
    { ...options, skip: !enabled || !showRequisitions },
  );
  const showOrders = view === 'orders' || view === 'receipts';
  const orders = useLiveListQuery(
    {
      service: 'procurement',
      path: '/orders?page=' + page + (manage && status ? '&status=' + status : ''),
    },
    { ...options, skip: !enabled || !showOrders },
  );
  const suppliers = useLiveListQuery(
    { service: 'procurement', path: '/suppliers?status=ALL' },
    { ...options, skip: !enabled || view !== 'suppliers' },
  );
  const items = useLiveListQuery(
    { service: 'inventory', path: '/items' },
    { ...options, skip: !enabled || !personal },
  );
  const queries = [requisitions, orders, suppliers];
  const paged = showOrders ? orders : requisitions;
  const send: Send = async (path, body, method) => {
    setMessage('');
    const result = await save({ service: 'procurement', path, method, body });
    setMessage(result.error ? errorText(result.error) : 'Saved');
    return !result.error;
  };
  async function submitter(
    event: FormEvent<HTMLFormElement>,
    path: string,
    numbers: string[] = [],
  ) {
    event.preventDefault();
    const target = event.currentTarget;
    if (await send(path, formBody(target, numbers), 'POST')) target.reset();
  }
  const statuses =
    view === 'orders' || view === 'receipts'
      ? ['ISSUED', 'PARTIAL', 'RECEIVED', 'CANCELLED']
      : ['PENDING', 'APPROVED', 'ORDERED', 'REJECTED', 'CANCELLED'];
  return (
    <div className="space-y-5">
      <PageHeader
        breadcrumbs={[{ label: 'Dashboard', path: '/dashboard' }, { label: 'Procurement' }]}
        title={labels[view] || 'Procurement'}
      />
      <nav className="flex flex-wrap gap-2">
        {links.map((key) => (
          <NavLink
            key={key}
            to={'/procurement/' + key}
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
        <p role="alert">Unable to load procurement records. Refresh to retry.</p>
      )}
      {queries.some((q) => q.isFetching) && <p role="status">Loading…</p>}
      {message && <p role="status">{message}</p>}

      {enabled && personal && (
        <form
          className={form}
          onSubmit={(event) =>
            void submitter(event, '/requisitions', ['quantity', 'estimatedPrice'])
          }
        >
          <strong>Request a purchase</strong>
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={stockItem}
              onChange={(e) => setStockItem(e.target.checked)}
            />{' '}
            Stock item from Inventory
          </label>
          {stockItem ? (
            <label>
              Item
              <select required name="itemId" className={selectStyle}>
                {items.currentData?.data.map((i) => (
                  <option key={i.id} value={i.id}>
                    {String(i.code)} · {String(i.name)} ({String(i.unit)})
                  </option>
                ))}
              </select>
            </label>
          ) : (
            <>
              <label>
                Description
                <Input required name="description" maxLength={300} />
              </label>
              <label>
                Unit
                <Input name="unit" maxLength={20} placeholder="each" />
              </label>
            </>
          )}
          <label>
            Quantity
            <Input required type="number" name="quantity" min="1" step="1" />
          </label>
          <label>
            Estimated unit price (RWF)
            <Input required type="number" name="estimatedPrice" min="0" step="1" />
          </label>
          <label>
            Justification
            <Input required name="justification" maxLength={1000} />
          </label>
          <Button type="submit" disabled={state.isLoading}>
            Submit requisition
          </Button>
        </form>
      )}

      {enabled &&
        (view === 'requisitions' || view === 'orders' || view === 'receipts') &&
        manage && (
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
              {statuses.map((s) => (
                <option key={s}>{s}</option>
              ))}
            </select>
          </label>
        )}

      {enabled && showRequisitions && requisitions.currentData && (
        <section className="space-y-3">
          {!requisitions.currentData.data.length && <p>No requisitions.</p>}
          {requisitions.currentData.data.map((r) => (
            <article className={card} key={r.id}>
              <strong className="break-words">
                {String(r.reference)} · {String(r.description)} · {String(r.quantity)}{' '}
                {String(r.unit)}
                {!personal && ' · ' + String(r.userName)}
              </strong>
              <p>
                {String(r.status)} · estimated {rwf(r.estimatedTotal)}
                {r.orderReference
                  ? ` · order ${String(r.orderReference)} ${String(r.orderStatus)} (${String(r.received)} received)`
                  : ''}
              </p>
              <p className="break-words">{String(r.justification)}</p>
              {r.comments ? <p className="break-words">Comments: {String(r.comments)}</p> : null}
              {personal && r.status === 'PENDING' && (
                <Button
                  variant="outline"
                  disabled={state.isLoading}
                  onClick={() => {
                    if (window.confirm('Cancel this requisition?'))
                      void send(
                        '/requisitions/' + encodeURIComponent(r.id),
                        { status: 'CANCELLED' },
                        'PATCH',
                      );
                  }}
                >
                  Cancel requisition
                </Button>
              )}
              {view === 'approvals' && (
                <form
                  className="grid max-w-xl gap-3"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void send(
                      '/requisitions/' + encodeURIComponent(r.id),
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
                    placeholder="Comments"
                  />
                  <Button type="submit" disabled={state.isLoading}>
                    Confirm decision
                  </Button>
                </form>
              )}
              {view === 'requisitions' && manage && r.status === 'APPROVED' && (
                <LazyDetails summary="Order">
                  <OrderForm requisition={r} send={send} busy={state.isLoading} />
                </LazyDetails>
              )}
            </article>
          ))}
        </section>
      )}

      {enabled && showOrders && orders.currentData && (
        <section className="space-y-3">
          {!orders.currentData.data.length && <p>No purchase orders.</p>}
          {orders.currentData.data.map((o) => (
            <article className={card} key={o.id}>
              <strong className="break-words">
                {String(o.reference)} · {String(o.description)} · {String(o.supplierName)}
              </strong>
              <p>
                {String(o.status)} · {String(o.received)} of {String(o.quantity)} {String(o.unit)}{' '}
                received · {rwf(o.total)}
              </p>
              <p>
                Requisition {String(o.requisitionReference)} by {String(o.requesterName)} · issued
                by {String(o.issuedByName)}
              </p>
              {view === 'orders' && o.status === 'ISSUED' && (
                <Button
                  variant="outline"
                  disabled={state.isLoading}
                  onClick={() => {
                    if (window.confirm('Cancel this purchase order?'))
                      void send(
                        '/orders/' + encodeURIComponent(o.id),
                        { status: 'CANCELLED' },
                        'PATCH',
                      );
                  }}
                >
                  Cancel order
                </Button>
              )}
              {view === 'receipts' &&
                receive &&
                (o.status === 'ISSUED' || o.status === 'PARTIAL') &&
                (o.issuedBy === user?.id ? (
                  <p>Another storekeeper must receive your own order.</p>
                ) : (
                  <LazyDetails summary="Receive">
                    <ReceiveForm order={o} send={send} busy={state.isLoading} />
                  </LazyDetails>
                ))}
            </article>
          ))}
        </section>
      )}

      {enabled && view === 'suppliers' && (
        <>
          <form className={form} onSubmit={(event) => void submitter(event, '/suppliers')}>
            <label>
              Code
              <Input required name="code" maxLength={32} pattern="[A-Za-z0-9_\-]+" />
            </label>
            <label>
              Name
              <Input required name="name" maxLength={160} />
            </label>
            <label>
              Contact
              <Input
                required
                name="contact"
                maxLength={300}
                placeholder="Email, phone or address"
              />
            </label>
            <Button type="submit" disabled={state.isLoading}>
              Add supplier
            </Button>
          </form>
          {suppliers.currentData?.data.map((s) => (
            <article className={card} key={s.id}>
              <strong>
                {String(s.code)} · {String(s.name)}
              </strong>
              <p className="break-words">
                {String(s.contact)} · {String(s.status)}
              </p>
              <Button
                variant="outline"
                disabled={state.isLoading}
                onClick={() =>
                  void send(
                    '/suppliers/' + encodeURIComponent(s.id),
                    { status: s.status === 'ACTIVE' ? 'SUSPENDED' : 'ACTIVE' },
                    'PATCH',
                  )
                }
              >
                {s.status === 'ACTIVE' ? 'Suspend supplier' : 'Reinstate'}
              </Button>
            </article>
          ))}
        </>
      )}

      {enabled && view !== 'suppliers' && (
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
