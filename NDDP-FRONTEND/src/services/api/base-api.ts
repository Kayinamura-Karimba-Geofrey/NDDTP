import { createApi, fetchBaseQuery } from '@reduxjs/toolkit/query/react';
import type { BaseQueryFn, FetchArgs, FetchBaseQueryError } from '@reduxjs/toolkit/query';
import { API_SERVICE_BASE } from '@/constants/services';
import type { ServiceKey } from '@/constants/services';
import { TOKEN_KEYS } from '@/constants/app';
import { unwrapApiResponse } from '@/utils/api-response';
import { redirectToSessionExpired } from '@/utils/auth-storage';

export interface ServiceFetchArgs extends FetchArgs {
  service: ServiceKey;
  skipAuthRedirect?: boolean;
}

const rawBaseQuery = fetchBaseQuery({
  baseUrl: API_SERVICE_BASE,
  prepareHeaders: (headers) => {
    const token =
      sessionStorage.getItem(TOKEN_KEYS.ACCESS) ?? localStorage.getItem(TOKEN_KEYS.ACCESS);
    if (token) headers.set('Authorization', `Bearer ${token}`);
    headers.set('X-Correlation-Id', crypto.randomUUID());
    return headers;
  },
});

function resolveUrl(args: string | ServiceFetchArgs): string {
  if (typeof args === 'string') return args;
  const path = args.url ?? '';
  const normalized = path.startsWith('/') ? path : `/${path}`;
  if (!args.service) return normalized;
  return `/${args.service}${normalized}`;
}

function toFetchArgs(args: string | ServiceFetchArgs): string | FetchArgs {
  if (typeof args === 'string') return args;
  const { service: _service, skipAuthRedirect: _skip, ...fetchArgs } = args;
  return { ...fetchArgs, url: resolveUrl(args) };
}

function isPublicAuthPath(url: string): boolean {
  return (
    url.includes('/auth/login') ||
    url.includes('/auth/mfa/verify') ||
    url.includes('/auth/refresh') ||
    url.includes('/auth/forgot-password') ||
    url.includes('/auth/reset-password')
  );
}

// Concurrent queries must share one rotation of the same single-use refresh token.
const rotations = new Map<string, Promise<boolean>>();

const baseQueryWithReauth: BaseQueryFn<
  string | ServiceFetchArgs,
  unknown,
  FetchBaseQueryError
> = async (args, api, extraOptions) => {
  const url = resolveUrl(args);
  const skipRedirect = typeof args !== 'string' && args.skipAuthRedirect;

  const storage = sessionStorage.getItem(TOKEN_KEYS.REFRESH) ? sessionStorage : localStorage;
  const refreshToken = storage.getItem(TOKEN_KEYS.REFRESH);
  const accessToken = storage.getItem(TOKEN_KEYS.ACCESS);
  let result = await rawBaseQuery(toFetchArgs(args), api, extraOptions);
  if (result.error?.status !== 401 || skipRedirect || isPublicAuthPath(url) || !refreshToken)
    return result;
  if (storage.getItem(TOKEN_KEYS.REFRESH) !== refreshToken) {
    // A late response must never replay a previous account's request.
    return result;
  }
  let pending = rotations.get(refreshToken);
  if (!pending) {
    pending = (async () => {
      const response = await rawBaseQuery(
        toFetchArgs(
          serviceQuery('auth', '/auth/refresh', { method: 'POST', body: { refreshToken } }),
        ),
        { ...api, signal: AbortSignal.timeout(15000) },
        extraOptions,
      );
      if (
        storage.getItem(TOKEN_KEYS.REFRESH) !== refreshToken ||
        storage.getItem(TOKEN_KEYS.ACCESS) !== accessToken
      )
        return false;
      if (response.error) {
        if (response.error.status === 401) redirectToSessionExpired();
        return false;
      }
      const tokens = unwrapApiResponse<{ accessToken: string; refreshToken: string }>(
        response.data,
      );
      if (!tokens?.accessToken || !tokens.refreshToken) return false;
      storage.setItem(TOKEN_KEYS.ACCESS, tokens.accessToken);
      storage.setItem(TOKEN_KEYS.REFRESH, tokens.refreshToken);
      return true;
    })().finally(() => rotations.delete(refreshToken));
    rotations.set(refreshToken, pending);
  }
  if ((await pending) && !api.signal.aborted) {
    result = await rawBaseQuery(toFetchArgs(args), api, extraOptions);
  }

  return result;
};

export const baseApi = createApi({
  reducerPath: 'api',
  baseQuery: baseQueryWithReauth,
  tagTypes: [
    'LiveRecords',
    'Auth',
    'Dashboard',
    'Personnel',
    'Notification',
    'Profile',
    'Search',
    'Module',
    'Cloud',
    'Sessions',
    'LoginHistory',
    'Devices',
    'Mfa',
    'Roles',
    'Permissions',
    'Assignments',
    'Users',
    'Departments',
    'PersonnelDepartments',
    'PersonnelUnits',
    'PersonnelQualifications',
    'PersonnelTransfers',
    'PersonnelPromotions',
    'PersonnelHistory',
    'PersonnelPositions',
    'PersonnelSkills',
    'PersonnelAwards',
    'PersonnelDocuments',
    'PersonnelDependents',
    'PersonnelEmergencyContacts',
    'RecruitmentVacancies',
    'RecruitmentApplications',
    'RecruitmentPipeline',
    'RecruitmentInterviews',
    'LeaveRequests',
    'LeaveBalances',
    'LeaveTypes',
    'LeaveApprovals',
    'WelfarePrograms',
    'WelfareClaims',
    'WelfareApprovals',
    'WelfareApplications',
    'MedicalAppointments',
    'MedicalClearances',
    'MedicalApprovals',
    'MedicalProfiles',
    'MedicalAssessments',
    'MedicalVaccinations',
    'MedicalLabResults',
    'MedicalReferrals',
    'MedicalDocuments',
    'MedicalIncidents',
    'MedicalFitness',
    'MedicalHistory',
    'MedicalCampaigns',
    'RecruitmentRequisitions',
    'RecruitmentWorkforceRequests',
    'RecruitmentOffers',
    'RecruitmentCandidates',
    'RecruitmentAssessments',
    'RecruitmentTalentPool',
    'TrainingCourses',
    'TrainingEnrollments',
    'TrainingCertifications',
    'TrainingApprovals',
    'TrainingPrograms',
    'TrainingLearningPaths',
    'TrainingInstructors',
    'TrainingClassrooms',
    'TrainingAssessments',
    'TrainingExaminations',
    'TrainingAttendance',
    'TrainingMaterials',
    'TrainingCompetencies',
    'TrainingRequests',
    'TrainingHistory',
    'Assets',
    'AssetCategories',
    'AssetAssignments',
    'AssetTransfers',
    'AssetReturns',
    'AssetMaintenance',
    'AssetInspections',
    'AssetWarranties',
    'AssetReservations',
    'AssetDisposals',
    'AssetAuditHistory',
    'AssetDocuments',
    'InventoryItems',
    'InventoryWarehouses',
    'InventoryCategories',
    'InventoryRequests',
    'InventoryStockLevels',
    'InventoryReceipts',
    'InventoryIssues',
    'InventoryTransfers',
    'InventoryAdjustments',
    'InventoryCounts',
    'InventoryBatches',
    'InventoryExpiry',
    'InventoryReorder',
    'InventorySuppliers',
    'InventoryUoms',
    'ProcurementRequisitions',
    'ProcurementSuppliers',
    'ProcurementOrders',
    'ProcurementRequests',
    'ProcurementPlans',
    'ProcurementEvaluations',
    'ProcurementRegistrations',
    'ProcurementRfqs',
    'ProcurementTenders',
    'ProcurementBids',
    'ProcurementContracts',
    'ProcurementReceipts',
    'ProcurementInvoices',
    'ProcurementApprovals',
    'ProcurementCalendar',
    'FinanceBudgets',
    'FinanceCostCenters',
    'FinanceExpenditures',
    'FinanceInvoices',
    'FinancePayments',
    'FinanceFiscalYears',
    'FinancePrograms',
    'FinanceTransfers',
    'FinanceCommitments',
    'FinanceRevenue',
    'FinanceReceivables',
    'FinancePayables',
    'FinanceAudit',
    'FinanceApprovals',
    'FinanceCalendar',
    'PerformanceGoals',
    'PerformanceReviews',
    'PerformanceCycles',
    'PerformancePlans',
    'PerformanceKpis',
    'PerformanceCompetencies',
    'PerformanceFeedback',
    'PerformanceRecognition',
    'PerformanceDevelopmentPlans',
    'PerformanceCoaching',
    'PerformanceApprovals',
    'FleetVehicles',
    'FleetAssignments',
    'FleetTrips',
    'FleetInspections',
    'FleetDrivers',
    'FleetLicenses',
    'FleetFuel',
    'FleetMaintenance',
    'FleetIncidents',
    'FleetParking',
    'FleetApprovals',
    'FleetHistory',
    'FleetCalendar',
    'DmsDocuments',
    'DmsShared',
    'DmsApprovals',
    'DmsSignatures',
    'WorkflowTemplates',
    'WorkflowInstances',
    'WorkflowTasks',
    'WorkflowChains',
    'WorkflowRules',
    'WorkflowDelegations',
    'WorkflowEscalations',
    'WorkflowSla',
    'WorkflowAutomation',
    'WorkflowHistory',
    'NotificationInbox',
    'NotificationTemplates',
    'NotificationPreferences',
    'NotificationAnnouncements',
    'NotificationBroadcasts',
    'NotificationScheduled',
    'NotificationReminders',
    'NotificationDeliveries',
    'NotificationFailed',
    'NotificationRetryQueue',
    'ReportDefinitions',
    'ReportKpis',
    'ReportSchedules',
    'ReportSubscriptions',
    'ReportForecasts',
    'ReportExports',
    'ReportWidgets',
    'AuditLogs',
    'SecurityEvents',
    'MonitoringAlerts',
    'MessagingChannels',
    'MessagingMessages',
    'MessagingMembers',
    'MessagingReceipts',
    'MessagingPresence',
    'MessagingFiles',
    'Calendars',
    'CalendarEvents',
    'CalendarAttendees',
    'CalendarRooms',
    'CalendarHolidays',
    'CalendarConflicts',
    'VisitSites',
    'VisitorDirectory',
    'VisitRequests',
    'CheckInLogs',
    'VisitorBlacklist',
    'VisitorBadges',
    'MaintenanceCategories',
    'MaintenanceRequests',
    'WorkOrders',
    'MaintenanceTechnicians',
    'MaintenanceParts',
    'MaintenancePreventive',
    'MaintenanceSla',
    'FacilityTypes',
    'FacilitiesDirectory',
    'FacilitySpaces',
    'SpaceBookings',
    'FacilityUtilities',
    'FacilityInspections',
    'FacilityAccess',
    'LogisticsLocations',
    'TransportRoutes',
    'Shipments',
    'ShipmentTracking',
    'SearchIndexes',
    'SearchDocuments',
    'SearchQueries',
    'AiAgents',
    'AiConversations',
    'AiMessages',
    'ConfigNamespaces',
    'ConfigEntries',
    'ConfigRevisions',
  ],
  endpoints: () => ({}),
});

export function serviceQuery(
  service: ServiceKey,
  path: string,
  options?: Omit<ServiceFetchArgs, 'service' | 'url'>,
): ServiceFetchArgs {
  return { service, url: path, ...options };
}
