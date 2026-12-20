import { useState, type FormEvent } from 'react';
import { NavLink } from 'react-router-dom';
import { Button, Input } from '@/components/ui';
import { PageHeader } from '@/components/shared/PageHeader';
import { useAppSelector } from '@/store';
import { useLiveListQuery, useSaveLiveRecordMutation, type Row } from './api';

const labels: Record<string, string> = {
  dashboard: 'My stock requests',
  requests: 'Stock requests',
  'stock-levels': 'Stock levels',
  items: 'Items',
  warehouses: 'Warehouses',
  'goods-receipt': 'Goods receipt',
  'goods-issue': 'Goods issue',
  transfers: 'Transfers',
  adjustments: 'Adjustments',
};
// Each movement view records and lists one kind of movement.
const movementViews: Record<string, string> = {
  'goods-receipt': 'RECEIPT',
  'goods-issue': 'ISSUE',
  transfers: 'TRANSFER',
  adjustments: 'ADJUSTMENT',
};
const selectStyle = 'block w-full rounded-md border bg-background p-2';
const card = 'space-y-2 rounded-xl border bg-card p-5';
const form = 'grid max-w-xl gap-4 rounded-xl border bg-card p-5';
function errorText(error: unknown) {
  const data = (error as { data?: { message?: unknown } })?.data;
  return typeof data?.message === 'string'
    ? data.message
    : 'Could not save. Refresh and try again.';
}
function Choice({ name, label, rows }: { name: string; label: string; rows: Row[] }) {
  return (
    <label>
      {label}
      <select required name={name} className={selectStyle}>
        {rows.map((r) => (
          <option key={r.id} value={r.id}>
            {String(r.code)} · {String(r.name)}
          </option>
        ))}
      </select>
    </label>
  );
}
export default function LiveInventory({ view }: { view: string }) {
  const user = useAppSelector((s) => s.auth.user);
  const can = (grant: string) =>
    !!user?.roles.includes('SUPER_ADMIN') ||
    !!user?.permissions.some((p) => p === '*' || p === grant);
  const manage = can('inventory.manage');
  const read = manage || can('inventory.read');
  const links = [
    'dashboard',
    ...(read ? ['stock-levels'] : []),
    ...(manage
      ? [
          'requests',
          'items',
          'warehouses',
          'goods-receipt',
          'goods-issue',
          'transfers',
          'adjustments',
        ]
      : []),
  ];
  const personal = view === 'dashboard' || (view === 'requests' && !manage);
  const enabled = personal || links.includes(view);
  const kind = movementViews[view];
  const [page, setPage] = useState(1);
  const [low, setLow] = useState(false);
  const [message, setMessage] = useState('');
  const [save, state] = useSaveLiveRecordMutation();
  const options = { refetchOnMountOrArgChange: true };
  const catalogView = view === 'items' || view === 'warehouses';
  const items = useLiveListQuery(
    { service: 'inventory', path: '/items' + (view === 'items' ? '?status=ALL' : '') },
    { ...options, skip: !enabled || !(personal || kind || view === 'items') },
  );
  const warehouses = useLiveListQuery(
    { service: 'inventory', path: '/warehouses' + (view === 'warehouses' ? '?status=ALL' : '') },
    { ...options, skip: !enabled || !(kind || view === 'warehouses' || view === 'requests') },
  );
  const levels = useLiveListQuery(
    { service: 'inventory', path: '/stock-levels?page=' + page + (low ? '&low=true' : '') },
    { ...options, skip: !enabled || view !== 'stock-levels' },
  );
  const moves = useLiveListQuery(
    { service: 'inventory', path: '/movements?page=' + page + '&kind=' + (kind ?? '') },
    { ...options, skip: !enabled || !kind },
  );
  const requests = useLiveListQuery(
    {
      service: 'inventory',
      path: (personal ? '/requests/me' : '/requests/pending') + '?page=' + page,
    },
    { ...options, skip: !enabled || !(personal || view === 'requests') },
  );
  const queries = [items, warehouses, levels, moves, requests];
  const paged = kind ? moves : view === 'stock-levels' ? levels : requests;
  async function send(path: string, body: Record<string, unknown>, method: 'POST' | 'PATCH') {
    setMessage('');
    const result = await save({ service: 'inventory', path, method, body });
    setMessage(result.error ? errorText(result.error) : 'Saved');
    return !result.error;
  }
  function submitter(path: string, numbers: string[] = [], extra: Record<string, unknown> = {}) {
    return async (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      const target = event.currentTarget;
      const body: Record<string, unknown> = {
        ...Object.fromEntries(new FormData(target)),
        ...extra,
      };
      for (const key of Object.keys(body)) if (body[key] === '') delete body[key];
      for (const key of numbers) if (key in body) body[key] = Number(body[key]);
      if (await send(path, body, 'POST')) target.reset();
    };
  }
  const activeItems = items.currentData?.data.filter((i) => i.status === 'ACTIVE') ?? [];
  const activeStores = warehouses.currentData?.data.filter((w) => w.status === 'ACTIVE') ?? [];
  const stores = warehouses.currentData?.data ?? [];
  return (
    <div className="space-y-5">
      <PageHeader
        breadcrumbs={[{ label: 'Dashboard', path: '/dashboard' }, { label: 'Inventory' }]}
        title={labels[view] || 'Inventory'}
      />
      <nav className="flex flex-wrap gap-2">
        {links.map((key) => (
          <NavLink
            key={key}
            to={'/inventory/' + key}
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
        <p role="alert">Unable to load inventory records. Refresh to retry.</p>
      )}
      {queries.some((q) => q.isFetching) && <p role="status">Loading…</p>}
      {message && <p role="status">{message}</p>}

      {enabled && personal && (
        <form className={form} onSubmit={submitter('/requests', ['quantity'])}>
          <strong>Request items</strong>
          <Choice name="itemId" label="Item" rows={activeItems} />
          <label>
            Quantity
            <Input required type="number" name="quantity" min="1" step="1" />
          </label>
          <label>
            Purpose
            <Input required name="purpose" maxLength={1000} />
          </label>
          <Button type="submit" disabled={state.isLoading || !activeItems.length}>
            Submit request
          </Button>
        </form>
      )}

      {enabled && view === 'warehouses' && (
        <form className={form} onSubmit={submitter('/warehouses')}>
          <label>
            Code
            <Input required name="code" maxLength={32} pattern="[A-Za-z0-9_\-]+" />
          </label>
          <label>
            Name
            <Input required name="name" maxLength={120} />
          </label>
          <label>
            Location
            <Input required name="location" maxLength={160} />
          </label>
          <Button type="submit" disabled={state.isLoading}>
            Add warehouse
          </Button>
        </form>
      )}
      {enabled && view === 'items' && (
        <form className={form} onSubmit={submitter('/items', ['reorderLevel'])}>
          <label>
            Code
            <Input required name="code" maxLength={32} pattern="[A-Za-z0-9_\-]+" />
          </label>
          <label>
            Name
            <Input required name="name" maxLength={160} />
          </label>
          <label>
            Category
            <Input name="category" maxLength={80} placeholder="General" />
          </label>
          <label>
            Unit
            <Input required name="unit" maxLength={20} placeholder="each, box, litre" />
          </label>
          <label>
            Reorder level
            <Input type="number" name="reorderLevel" min="0" step="1" defaultValue="0" />
          </label>
          <Button type="submit" disabled={state.isLoading}>
            Add item
          </Button>
        </form>
      )}
      {enabled &&
        catalogView &&
        (view === 'items' ? items : warehouses).currentData?.data.map((row) => {
          const isItem = view === 'items';
          const on = row.status === 'ACTIVE';
          return (
            <article className={card} key={row.id}>
              <strong className="break-words">
                {String(row.code)} · {String(row.name)}
              </strong>
              <p>
                {isItem
                  ? `${String(row.category)} · ${String(row.unit)} · reorder at ${String(row.reorderLevel)}`
                  : String(row.location)}{' '}
                · {String(row.status)}
              </p>
              <Button
                variant="outline"
                disabled={state.isLoading}
                onClick={() =>
                  void send(
                    (isItem ? '/items/' : '/warehouses/') + encodeURIComponent(row.id),
                    { status: on ? (isItem ? 'RETIRED' : 'CLOSED') : 'ACTIVE' },
                    'PATCH',
                  )
                }
              >
                {on ? (isItem ? 'Retire item' : 'Close warehouse') : 'Reactivate'}
              </Button>
            </article>
          );
        })}

      {enabled && kind && (
        <form className={form} onSubmit={submitter('/movements', ['quantity', 'delta'], { kind })}>
          <Choice
            name="itemId"
            label="Item"
            rows={kind === 'RECEIPT' ? activeItems : (items.currentData?.data ?? [])}
          />
          {kind === 'ADJUSTMENT' ? (
            <>
              <Choice name="warehouseId" label="Warehouse" rows={stores} />
              <label>
                Change (negative to remove)
                <Input required type="number" name="delta" step="1" />
              </label>
            </>
          ) : (
            <>
              {kind !== 'RECEIPT' && <Choice name="fromWarehouseId" label="From" rows={stores} />}
              {kind !== 'ISSUE' && <Choice name="toWarehouseId" label="To" rows={activeStores} />}
              <label>
                Quantity
                <Input required type="number" name="quantity" min="1" step="1" />
              </label>
            </>
          )}
          <label>
            {kind === 'ADJUSTMENT' ? 'Reason' : 'Note'}
            <Input required={kind === 'ADJUSTMENT'} name="note" maxLength={1000} />
          </label>
          <Button type="submit" disabled={state.isLoading}>
            Record {labels[view]?.toLowerCase()}
          </Button>
        </form>
      )}
      {enabled &&
        kind &&
        moves.currentData?.data.map((m) => (
          <article className={card} key={m.id}>
            <strong>
              {String(m.reference)} · {String(m.itemCode)} · {String(m.quantity)} {String(m.unit)}
            </strong>
            <p>
              {m.fromWarehouse ? 'from ' + String(m.fromWarehouse) + ' ' : ''}
              {m.toWarehouse ? 'to ' + String(m.toWarehouse) + ' ' : ''}· {String(m.actorName)} ·{' '}
              {new Date(String(m.at)).toLocaleString()}
            </p>
            {m.note ? <p className="break-words">{String(m.note)}</p> : null}
          </article>
        ))}

      {enabled && view === 'stock-levels' && (
        <>
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={low}
              onChange={(e) => {
                setLow(e.target.checked);
                setPage(1);
              }}
            />{' '}
            Only items below reorder level
          </label>
          {levels.currentData?.data.map((l) => (
            <article className={card} key={l.id}>
              <strong>
                {String(l.code)} · {String(l.name)}
                {l.low ? ' · LOW STOCK' : ''}
              </strong>
              <p>
                {String(l.total)} {String(l.unit)} in stock · reorder at {String(l.reorderLevel)}
              </p>
              <p>
                {(l.warehouses as { warehouse: string; quantity: number }[])
                  .map((w) => w.warehouse + ': ' + w.quantity)
                  .join(' · ') || 'No stock held'}
              </p>
            </article>
          ))}
        </>
      )}

      {enabled && (personal || view === 'requests') && requests.currentData && (
        <section className="space-y-3">
          <h2 className="text-lg font-semibold">{personal ? 'My requests' : 'Pending requests'}</h2>
          {!requests.currentData.data.length && <p>No requests.</p>}
          {requests.currentData.data.map((r) => (
            <article className={card} key={r.id}>
              <strong className="break-words">
                {String(r.reference)} · {String(r.itemCode)} · {String(r.quantity)} {String(r.unit)}
                {!personal && ' · ' + String(r.userName)}
              </strong>
              <p>
                {String(r.status)}
                {r.warehouseCode ? ' · from ' + String(r.warehouseCode) : ''}
              </p>
              <p className="break-words">{String(r.purpose)}</p>
              {r.comments ? <p className="break-words">Comments: {String(r.comments)}</p> : null}
              {personal && r.status === 'PENDING' && (
                <Button
                  variant="outline"
                  disabled={state.isLoading}
                  onClick={() => {
                    if (window.confirm('Cancel this request?'))
                      void send(
                        '/requests/' + encodeURIComponent(r.id),
                        { status: 'CANCELLED' },
                        'PATCH',
                      );
                  }}
                >
                  Cancel request
                </Button>
              )}
              {!personal && r.status === 'PENDING' && (
                <form
                  className="grid max-w-xl gap-3"
                  onSubmit={(event) => {
                    event.preventDefault();
                    const data = Object.fromEntries(new FormData(event.currentTarget));
                    if (!data.comments) delete data.comments;
                    if (data.status === 'REJECTED') delete data.warehouseId;
                    void send('/requests/' + encodeURIComponent(r.id), data, 'PATCH');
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
                    <option value="FULFILLED">Issue stock</option>
                    <option value="REJECTED">Reject</option>
                  </select>
                  <Choice name="warehouseId" label="Issue from" rows={activeStores} />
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
            </article>
          ))}
        </section>
      )}
      {enabled && (kind || view === 'stock-levels' || personal || view === 'requests') && (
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
