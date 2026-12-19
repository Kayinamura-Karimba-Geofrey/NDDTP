import { baseApi, serviceQuery } from '@/services/api/base-api';
import type { Domain } from './catalog';
export type Row = Record<string, unknown> & { id: string };
export type List = {
  unreadCount?: number;
  data: Row[];
  meta?: { total: number; totalPages: number };
};
export const liveApi = baseApi.injectEndpoints({
  endpoints: (build) => ({
    liveList: build.query<List, { service: Domain | 'leave'; path: string }>({
      query: ({ service, path }) => serviceQuery(service, path),
      transformResponse: (value: Row[] | List) => (Array.isArray(value) ? { data: value } : value),
      providesTags: (_r, _e, { service }) => [{ type: 'LiveRecords', id: service }],
    }),
    liveRecord: build.query<Row, { service: 'user' | 'personnel'; id: string }>({
      query: ({ service, id }) =>
        serviceQuery(
          service,
          (service === 'user' ? '/users/' : '/personnel/') + encodeURIComponent(id),
        ),
      providesTags: (_r, _e, { service }) => [{ type: 'LiveRecords', id: service }],
    }),
    saveLiveRecord: build.mutation<
      Row | undefined,
      {
        service: 'personnel' | 'notification' | 'leave';
        path: string;
        body?: Record<string, unknown>;
        method?: 'POST' | 'PUT' | 'PATCH';
      }
    >({
      query: ({ service, path, body, method = 'POST' }) =>
        serviceQuery(service, path, { method, body }),
      invalidatesTags: (_r, _e, { service }) => [
        { type: 'LiveRecords', id: service },
        ...(service === 'notification' ? ['NotificationInbox' as const] : []),
      ],
    }),
  }),
});
export const { useLiveListQuery, useLiveRecordQuery, useSaveLiveRecordMutation } = liveApi;
