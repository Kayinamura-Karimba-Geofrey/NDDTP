import { useState } from 'react';
import { Link, NavLink, useNavigate, useParams } from 'react-router-dom';
import { Card, CardContent, Button, Input } from '@/components/ui';
import { PageHeader } from '@/components/shared/PageHeader';
import { DataTable, type DataTableColumn } from '@/components/shared/DataTable';
import { useAppSelector } from '@/store';
import { allowed, dashboards, resources, titles, type Resource, type Domain } from './catalog';
import { RecordForm } from './RecordForm';
import { label, profileFields } from './catalog';
import { useLiveListQuery, useLiveRecordQuery, useSaveLiveRecordMutation, type Row } from './api';

function useGrants() {
  const user = useAppSelector((s) => s.auth.user);
  return user?.roles.includes('SUPER_ADMIN') ? ['*'] : (user?.permissions ?? []);
}
function links(service: Domain, grants: string[]) {
  return Object.entries(resources).filter(
    ([, r]) => r.service === service && allowed(service, r.permission, grants),
  );
}
function Nav({ service }: { service: Domain }) {
  const grants = useGrants();
  return (
    <nav aria-label={titles[service]} className="mb-5 flex flex-wrap gap-2">
      {links(service, grants).map(([path, r]) => (
        <NavLink
          key={path}
          to={'/' + path}
          className={({ isActive }) =>
            'rounded-md px-3 py-2 text-sm ' +
            (isActive ? 'bg-primary text-primary-foreground' : 'bg-muted hover:underline')
          }
        >
          {r.title}
        </NavLink>
      ))}
      {service === 'notification' && (
        <Link to="/notifications/preferences" className="p-2 text-sm underline">
          Preferences
        </Link>
      )}
    </nav>
  );
}
function Metric({ path, resource }: { path: string; resource: Resource }) {
  const { data, isError } = useLiveListQuery(
    { service: resource.service, path: resource.endpoint + (resource.paged ? '?limit=1' : '') },
    { refetchOnMountOrArgChange: true },
  );
  return (
    <Link to={'/' + path} className="rounded-xl border bg-card p-5 hover:border-primary">
      <span className="text-sm text-muted-foreground">{resource.title}</span>
      <div className="mt-3 text-2xl font-semibold">
        {isError ? 'Unavailable' : (data?.meta?.total ?? data?.data.length ?? '…')}
      </div>
    </Link>
  );
}
function Overview({ service }: { service?: Domain }) {
  const grants = useGrants();
  const user = useAppSelector((s) => s.auth.user);
  const title = service ? titles[service] : 'Welcome, ' + (user?.firstName ?? '');
  const entries = service
    ? links(service, grants)
    : Object.entries(dashboards).flatMap(([, domain]) => links(domain, grants).slice(0, 1));
  return (
    <>
      <PageHeader
        title={title}
        breadcrumbs={[
          { label: 'Dashboard', path: '/dashboard' },
          { label: service ? title : 'Overview' },
        ]}
      />
      {service && <Nav service={service} />}
      {!entries.length && <p role="alert">You do not have access to these records.</p>}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {entries.map(([path, r]) => (
          <Metric key={path} path={path} resource={r} />
        ))}
      </div>
      {!service && (
        <div className="mt-6 flex flex-wrap gap-5 rounded-xl border bg-card p-5">
          {[
            ['/leave/dashboard', 'Leave management'],
            ['/calendar/dashboard', 'My calendar'],
            ['/training/dashboard', 'My learning'],
            ['/performance/dashboard', 'My performance'],
            ['/recruitment/dashboard', 'Open vacancies'],
            ['/welfare/dashboard', 'My welfare'],
            ['/inventory/dashboard', 'Stock requests'],
            ['/fleet/dashboard', 'My trips'],
            ['/procurement/dashboard', 'My requisitions'],
            ['/visitors/requests/mine', 'My visitors'],
            ['/auth/security', 'Account security'],
            ['/auth/sessions', 'Sessions'],
            ['/auth/login-history', 'Login history'],
            ['/notifications/preferences', 'Notification preferences'],
          ].map(([url, name]) => (
            <Link key={url} to={url} className="text-primary underline">
              {name}
            </Link>
          ))}
        </div>
      )}
    </>
  );
}
function display(value: unknown) {
  if (value === undefined || value === null || value === '') return '—';
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (typeof value === 'string' && /^\d{4}-\d\d-\d\dT/.test(value))
    return new Date(value).toLocaleString();
  return String(value);
}
function ErrorNotice({ error }: { error: unknown }) {
  const status = (error as { status?: number })?.status;
  return (
    <p role="alert" className="rounded-lg border p-4">
      {status === 403
        ? 'You do not have access to these records.'
        : status === 404
          ? 'Record not found.'
          : 'Could not load records. Please try again.'}
    </p>
  );
}
function Records({ resource: r }: { resource: Resource }) {
  const [page, setPage] = useState(1);
  const [search, setSearch] = useState('');
  const [adding, setAdding] = useState(false);
  const [save, mutation] = useSaveLiveRecordMutation();
  const grants = useGrants();
  const params = new URLSearchParams({ page: String(page), limit: '25' });
  if (r.search && search) params.set('search', search);
  const {
    currentData: data,
    isFetching,
    error,
    refetch,
  } = useLiveListQuery(
    { service: r.service, path: r.endpoint + (r.paged ? '?' + params : '') },
    { refetchOnMountOrArgChange: true },
  );
  const writable =
    grants.includes('*') ||
    grants.includes(r.service === 'notification' ? 'notification.manage' : 'personnel.write');
  const rows = data?.data ?? [];
  const filtered =
    !r.search && search
      ? rows.filter((row) =>
          r.columns.some((key) =>
            String(row[key] ?? '')
              .toLowerCase()
              .includes(search.toLowerCase()),
          ),
        )
      : rows;
  const pages = data?.meta?.totalPages ?? Math.max(1, Math.ceil(filtered.length / 25));
  const columns: DataTableColumn<Row>[] = r.columns.map((key) => ({
    key,
    header: label(key),
    render: (row) => {
      if (key === 'isRead' || key === 'opened') return row[key] ? 'Read' : 'Unread';
      if (key === 'userId' && row[key] && allowed('user', undefined, grants))
        return (
          <Link className="underline" to={'/users/' + encodeURIComponent(String(row[key]))}>
            {display(row[key])}
          </Link>
        );
      if (key === 'personnelId' && row[key])
        return (
          <Link className="underline" to={'/personnel/' + encodeURIComponent(String(row[key]))}>
            {display(row[key])}
          </Link>
        );
      return (
        <span className="block max-w-sm whitespace-pre-wrap break-words">{display(row[key])}</span>
      );
    },
  }));
  if (['users', 'personnel'].includes(r.endpoint))
    columns.push({
      key: 'detail',
      header: '',
      render: (row) => (
        <Link
          className="text-primary underline"
          to={'/' + r.endpoint + '/' + encodeURIComponent(row.id)}
        >
          View
        </Link>
      ),
    });
  if (r.endpoint === 'notifications/inbox')
    columns.push({
      key: 'read',
      header: '',
      render: (row) =>
        !row.isRead && (
          <Button
            size="sm"
            disabled={mutation.isLoading}
            onClick={() =>
              save({
                service: 'notification',
                path: 'notifications/' + encodeURIComponent(row.id) + '/read',
              })
            }
          >
            Mark read
          </Button>
        ),
    });
  return (
    <>
      <PageHeader
        title={r.title}
        breadcrumbs={[{ label: titles[r.service] }, { label: r.title }]}
        actions={
          writable && r.endpoint === 'personnel' ? (
            <Link className="text-primary underline" to="/personnel/new">
              Register personnel
            </Link>
          ) : writable && r.write && !adding ? (
            <Button onClick={() => setAdding(true)}>Create</Button>
          ) : null
        }
      />
      <Nav service={r.service} />
      {adding && (
        <RecordForm resource={r} onSaved={() => setAdding(false)} cancel={() => setAdding(false)} />
      )}
      {mutation.isError && <p role="alert">Could not mark the message as read.</p>}
      <Card className="mt-4">
        <CardContent className="space-y-4 pt-5">
          <div className="flex justify-between gap-3">
            <Input
              aria-label="Search records"
              placeholder={r.paged && !r.search ? 'Filter this page' : 'Search records'}
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setPage(1);
              }}
            />
            <Button variant="outline" disabled={isFetching} onClick={() => refetch()}>
              Refresh
            </Button>
          </div>
          {error ? (
            <ErrorNotice error={error} />
          ) : !data ? (
            <p role="status">Loading…</p>
          ) : (
            <DataTable
              columns={columns}
              rows={r.paged ? filtered : filtered.slice((page - 1) * 25, page * 25)}
            />
          )}
          <div className="flex items-center justify-end gap-3 text-sm">
            <span>{data?.meta?.total ?? filtered.length} records</span>
            <Button
              variant="outline"
              size="sm"
              disabled={page <= 1}
              onClick={() => setPage(page - 1)}
            >
              Previous
            </Button>
            {page} / {pages}
            <Button
              variant="outline"
              size="sm"
              disabled={page >= pages}
              onClick={() => setPage(page + 1)}
            >
              Next
            </Button>
          </div>
        </CardContent>
      </Card>
    </>
  );
}
function Detail({ service, edit }: { service: 'user' | 'personnel'; edit: boolean }) {
  const { id = '' } = useParams();
  const navigate = useNavigate();
  const grants = useGrants();
  const { currentData: row, error } = useLiveRecordQuery({ service, id }, { skip: !id });
  const personnel = service === 'personnel';
  const back = () => navigate(id ? '/personnel/' + encodeURIComponent(id) : '/personnel/directory');
  if (error) return <ErrorNotice error={error} />;
  if (id && !row) return <p role="status">Loading…</p>;
  const write = grants.includes('*') || grants.includes('personnel.write');
  const heading = row ? [row.firstName, row.lastName].join(' ') : 'Register personnel';
  return (
    <>
      <PageHeader
        breadcrumbs={[{ label: titles[service] }, { label: heading }]}
        title={heading}
        actions={
          personnel && !edit && write ? (
            <Link to="edit" className="underline">
              Edit record
            </Link>
          ) : null
        }
      />
      <Nav service={service} />
      {edit ? (
        write ? (
          <RecordForm
            resource={resources['personnel/directory']}
            initial={row}
            onSaved={back}
            cancel={back}
          />
        ) : (
          <ErrorNotice error={{ status: 403 }} />
        )
      ) : (
        row && (
          <>
            <dl className="grid gap-5 rounded-xl border bg-card p-5 sm:grid-cols-2 lg:grid-cols-3">
              {(personnel
                ? profileFields
                : [
                    'employeeNumber',
                    'email',
                    'departmentId',
                    'rank',
                    'jobTitle',
                    'status',
                    'createdAt',
                  ]
              ).map((key) => (
                <div key={key}>
                  <dt className="text-sm text-muted-foreground">{label(key)}</dt>
                  <dd>{display(row[key])}</dd>
                </div>
              ))}
            </dl>
            {personnel ? (
              <Activity id={id} />
            ) : (
              grants.some((p) => p === '*' || p === 'authorization.read') && (
                <>
                  <Activity id={id} assignments manage={grants.includes('*')} />
                  {grants.includes('*') && <GrantRole id={id} />}
                </>
              )
            )}
          </>
        )
      )}
    </>
  );
}
// Super administrators grant roles here. The service refuses changes to one's own roles, and a
// change applies from the user's next sign-in or token refresh.
function GrantRole({ id }: { id: string }) {
  const self = useAppSelector((s) => s.auth.user?.id);
  const roles = useLiveListQuery({ service: 'authorization', path: 'roles?limit=100' });
  const [save, state] = useSaveLiveRecordMutation();
  const [message, setMessage] = useState('');
  if (id === self) return <p className="mt-3">Another administrator must change your roles.</p>;
  return (
    <form
      className="mt-3 flex flex-wrap items-end gap-3"
      onSubmit={async (event) => {
        event.preventDefault();
        const roleCode = new FormData(event.currentTarget).get('roleCode');
        const result = await save({
          service: 'authorization',
          path: 'assignments',
          body: { userId: id, roleCode },
        });
        setMessage(
          result.error
            ? String(
                (result.error as { data?: { message?: string } }).data?.message ??
                  'Could not grant the role',
              )
            : "Role granted. It applies from the user's next sign-in.",
        );
      }}
    >
      <label>
        Role
        <select required name="roleCode" className="block rounded-md border bg-background p-2">
          {roles.currentData?.data.map((r) => (
            <option key={r.id} value={String(r.code)}>
              {String(r.name)}
            </option>
          ))}
        </select>
      </label>
      <Button type="submit" disabled={state.isLoading}>
        Grant role
      </Button>
      {message && <p role="status">{message}</p>}
    </form>
  );
}
function Activity({
  id,
  assignments = false,
  manage = false,
}: {
  id: string;
  assignments?: boolean;
  manage?: boolean;
}) {
  const self = useAppSelector((s) => s.auth.user?.id);
  const [save, state] = useSaveLiveRecordMutation();
  const { currentData, error } = useLiveListQuery(
    assignments
      ? { service: 'authorization', path: 'assignments/user/' + encodeURIComponent(id) }
      : { service: 'personnel', path: 'personnel/' + encodeURIComponent(id) + '/service-history' },
  );
  const keys = assignments
    ? ['roleName', 'assignedAt', 'status']
    : ['eventDate', 'eventType', 'description', 'performedBy'];
  return (
    <section className="mt-5">
      <h2 className="mb-3 font-semibold">{assignments ? 'Role assignments' : 'Service history'}</h2>
      {error ? (
        <ErrorNotice error={error} />
      ) : currentData ? (
        <DataTable
          rows={currentData.data}
          columns={[
            ...keys.map((key) => ({
              key,
              header: label(key),
              render: (row: Row) => display(row[key]),
            })),
            ...(manage && id !== self
              ? [
                  {
                    key: 'revoke',
                    header: 'Action',
                    render: (row: Row) => (
                      <Button
                        variant="outline"
                        disabled={state.isLoading}
                        onClick={() => {
                          if (window.confirm('Revoke ' + String(row.roleName) + '?'))
                            void save({
                              service: 'authorization',
                              path: 'assignments/revoke',
                              body: { userId: id, roleCode: row.roleCode },
                            }).then((result) => {
                              if (result.error)
                                window.alert(
                                  String(
                                    (result.error as { data?: { message?: string } }).data
                                      ?.message ?? 'Could not revoke the role',
                                  ),
                                );
                            });
                        }}
                      >
                        Revoke
                      </Button>
                    ),
                  },
                ]
              : []),
          ]}
        />
      ) : (
        <p>Loading…</p>
      )}
    </section>
  );
}
export default function LivePage({ path, service }: { path: string; service?: Domain }) {
  if (path === 'dashboard' || dashboards[path]) return <Overview service={dashboards[path]} />;
  if (resources[path]) return <Records key={path} resource={resources[path]} />;
  if (path === 'users/:id') return <Detail service="user" edit={false} />;
  if (['personnel/new', 'personnel/:id', 'personnel/:id/edit'].includes(path))
    return <Detail service="personnel" edit={path !== 'personnel/:id'} />;
  return (
    <>
      <PageHeader
        breadcrumbs={[{ label: service ? titles[service] : 'Dashboard' }]}
        title="Feature unavailable"
        description="This operation has no live service endpoint. Choose an available view below."
      />
      {service && <Nav service={service} />}
    </>
  );
}
