import { baseApi, serviceQuery } from '@/services/api/base-api';
import type { Domain } from './catalog';
export type Row = Record<string, unknown> & { id: string };
// Services with their own live screens. Add a service here when its screen is connected.
type Workflow =
  | 'leave'
  | 'calendar'
  | 'training'
  | 'performance'
  | 'recruitment'
  | 'welfare'
  | 'inventory'
  | 'fleet'
  | 'procurement'
  | 'finance'
  | 'visitor';
export type List = {
  unreadCount?: number;
  data: Row[];
  meta?: { total: number; totalPages: number };
};
export const liveApi = baseApi.injectEndpoints({
  endpoints: (build) => ({
    liveList: build.query<List, { service: Domain | Workflow; path: string }>({
      query: ({ service, path }) => serviceQuery(service, path),
      transformResponse: (value: Row[] | List) => (Array.isArray(value) ? { data: value } : value),
      providesTags: (_r, _e, { service }) => [{ type: 'LiveRecords', id: service }],
    }),
    // Refresh the agenda after a write without refetching a cancelled event.
    calendarEvent: build.query<Row, string>({
      query: (id) => serviceQuery('calendar', '/events/' + encodeURIComponent(id)),
      keepUnusedDataFor: 0,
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
        service: 'personnel' | 'notification' | 'authorization' | Workflow;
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
export const {
  useCalendarEventQuery,
  useLiveListQuery,
  useLiveRecordQuery,
  useSaveLiveRecordMutation,
} = liveApi;
