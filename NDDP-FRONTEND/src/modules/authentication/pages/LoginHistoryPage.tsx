import { useState, useMemo } from 'react';
import dayjs from 'dayjs';
import { FiDownload, FiFilter } from 'react-icons/fi';

import { useGetLoginHistoryQuery } from '../api/security.api';
import { AuthSecurityNav } from '../components/AuthSecurityNav';
import { formatLoginResult, type LoginHistoryEntry } from '../constants/auth-mock-data';
import { PageHeader } from '@/components/shared/PageHeader';
import { DataTable, TablePagination, type DataTableColumn } from '@/components/shared/DataTable';
import { Button, Card, CardContent } from '@/components/ui';

function parseUserAgent(ua: string | null): { browser: string; device: string } {
  if (!ua) return { browser: '—', device: '—' };
  const browser = ua.includes('Chrome')
    ? 'Chrome'
    : ua.includes('Firefox')
      ? 'Firefox'
      : ua.includes('Safari')
        ? 'Safari'
        : ua.includes('Edge')
          ? 'Edge'
          : 'Other';
  const device =
    ua.includes('iPhone') || ua.includes('Android')
      ? 'Mobile'
      : ua.includes('iPad')
        ? 'Tablet'
        : 'Desktop';
  return { browser, device };
}

export function LoginHistoryPage() {
  const [page, setPage] = useState(1);
  const [statusFilter, setStatusFilter] = useState<'all' | 'success' | 'failed'>('all');
  const { data, isLoading, isError } = useGetLoginHistoryQuery({ page, limit: 10 });

  const filtered = useMemo(() => {
    const rows = data?.data ?? [];
    if (statusFilter === 'all') return rows;
    return rows.filter((row) => {
      const success = row.result === 'SUCCESS';
      return statusFilter === 'success' ? success : !success;
    });
  }, [data?.data, statusFilter]);

  function exportPage() {
    const url = URL.createObjectURL(
      new Blob([JSON.stringify(filtered, null, 2)], { type: 'application/json' }),
    );
    const a = document.createElement('a');
    a.href = url;
    a.download = 'login-history-page-' + page + '.json';
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  const columns: DataTableColumn<LoginHistoryEntry>[] = [
    {
      key: 'date',
      header: 'Date',
      render: (row) => dayjs(row.createdAt).format('MMM D, YYYY'),
    },
    {
      key: 'time',
      header: 'Time',
      render: (row) => dayjs(row.createdAt).format('HH:mm:ss'),
    },
    { key: 'ip', header: 'IP', render: (row) => row.ipAddress ?? '—' },
    {
      key: 'browser',
      header: 'Browser',
      render: (row) => parseUserAgent(row.userAgent).browser,
    },
    {
      key: 'device',
      header: 'Device',
      render: (row) => parseUserAgent(row.userAgent).device,
    },
    {
      key: 'status',
      header: 'Status',
      render: (row) => {
        const { label, success } = formatLoginResult(row.result);
        return <span className={success ? 'text-success' : 'text-danger'}>{label}</span>;
      },
    },
  ];

  return (
    <div>
      <PageHeader
        breadcrumbs={[
          { label: 'Authentication', path: '/auth/security' },
          { label: 'Login History' },
        ]}
        title="Login History"
        description="Review previous sign-in attempts on your account"
        actions={
          <Button variant="outline" disabled={!filtered.length} onClick={exportPage}>
            <FiDownload /> Download page
          </Button>
        }
      />
      <AuthSecurityNav />
      {isError && <p role="alert">Could not load sign-in history.</p>}
      <Card>
        <CardContent className="pt-6">
          <div className="mb-4 flex flex-wrap items-center gap-2">
            <FiFilter className="h-4 w-4 text-muted-foreground" />
            {(['all', 'success', 'failed'] as const).map((f) => (
              <button
                key={f}
                type="button"
                onClick={() => setStatusFilter(f)}
                className={`rounded-full px-3 py-1 text-xs font-medium capitalize ${
                  statusFilter === f
                    ? 'bg-primary text-primary-foreground'
                    : 'bg-muted text-muted-foreground'
                }`}
              >
                {f}
              </button>
            ))}
          </div>
          {isLoading ? (
            <div className="data-table-empty">Loading login history...</div>
          ) : (
            <>
              <DataTable
                columns={columns as unknown as DataTableColumn<Record<string, unknown>>[]}
                rows={filtered as unknown as Record<string, unknown>[]}
                rowKey={(row) => String(row.id)}
                emptyMessage="No login attempts found"
              />
              {data?.meta && (
                <TablePagination
                  page={data.meta.page}
                  totalPages={data.meta.totalPages}
                  total={data.meta.total}
                  pageSize={data.meta.limit}
                  hasPreviousPage={data.meta.hasPreviousPage}
                  hasNextPage={data.meta.hasNextPage}
                  onPrevious={() => setPage((p) => Math.max(1, p - 1))}
                  onNext={() => setPage((p) => p + 1)}
                />
              )}
            </>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
