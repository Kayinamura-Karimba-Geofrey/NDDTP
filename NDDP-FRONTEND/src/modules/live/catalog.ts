export type Domain = 'user' | 'authorization' | 'audit' | 'notification' | 'personnel';
export type Resource = {
  service: Domain;
  title: string;
  endpoint: string;
  columns: string[];
  paged?: boolean;
  search?: boolean;
  permission?: string;
  write?: string[];
};
export const resources: Record<string, Resource> = {};
function add(
  service: Domain,
  path: string,
  title: string,
  endpoint: string,
  columns: string,
  options: Partial<Resource> = {},
) {
  resources[path] = { service, title, endpoint, columns: columns.split(' '), ...options };
}
const directory = { paged: true, search: true };
add(
  'user',
  'users/list',
  'Users',
  'users',
  'employeeNumber firstName lastName email departmentId status',
  directory,
);
add('user', 'users/departments', 'Departments', 'departments', 'code name', { paged: true });
add(
  'authorization',
  'administration/roles',
  'Roles',
  'roles',
  'name code status userCount',
  directory,
);
add(
  'authorization',
  'administration/permissions',
  'Permissions',
  'permissions',
  'code module action permissionType status',
  directory,
);
add(
  'authorization',
  'administration/assignments',
  'Role assignments',
  'assignments',
  'userId roleName assignedAt status',
);
add(
  'audit',
  'audit/logs',
  'Audit logs',
  'audit-logs',
  'timestamp service action userId result correlationId',
  { paged: true },
);
add(
  'audit',
  'audit/security-events',
  'Security events',
  'security-events',
  'timestamp eventType severity userId source correlationId',
  { paged: true },
);
add(
  'notification',
  'notifications/my',
  'My inbox',
  'notifications/inbox',
  'createdAt title body sourceService isRead',
  { paged: true },
);
add(
  'notification',
  'notifications/announcements',
  'Announcements',
  'announcements',
  'title body category publishDate expiryDate',
  { write: ['title', 'body', 'category', 'expiryDate'] },
);
add(
  'notification',
  'notifications/broadcast',
  'Broadcasts',
  'broadcasts',
  'title sentAt recipients status',
  { write: ['title', 'body', 'recipientIds'], permission: 'notification.manage' },
);
add(
  'notification',
  'notifications/templates',
  'Templates',
  'templates',
  'name code subject channel createdAt',
  { write: ['name', 'code', 'subject', 'body'], permission: 'notification.manage' },
);
add(
  'notification',
  'notifications/delivery',
  'Delivery history',
  'delivery-logs',
  'recipient channel deliveredTime opened status',
  { permission: 'notification.manage' },
);
add(
  'personnel',
  'personnel/directory',
  'Personnel',
  'personnel',
  'serviceNumber firstName lastName department position serviceStatus',
  directory,
);
const linked: Record<string, string> = {
  units: 'name code departmentName headName',
  positions: 'name code department grade',
  qualifications: 'name institution type graduationDate',
  transfers: 'oldDepartment newDepartment effectiveDate reason',
  promotions: 'oldPosition newPosition effectiveDate reason',
  skills: 'skill category level',
  awards: 'title type date issuedBy',
  documents: 'name type uploadedAt',
  dependents: 'name relationship dateOfBirth',
  'emergency-contacts': 'name relationship phone',
};
for (const [endpoint, fields] of Object.entries(linked)) {
  const title = endpoint[0].toUpperCase() + endpoint.slice(1).replaceAll('-', ' ');
  const columns = (['units', 'positions'].includes(endpoint) ? '' : 'personnelId ') + fields;
  add('personnel', 'personnel/' + endpoint, title, endpoint, columns, {
    write: columns.split(' '),
  });
}
export const dashboards: Record<string, Domain> = {
  'users/dashboard': 'user',
  'administration/authorization': 'authorization',
  'audit/dashboard': 'audit',
  'notifications/dashboard': 'notification',
  'personnel/dashboard': 'personnel',
};
export const titles: Record<Domain, string> = {
  user: 'User management',
  authorization: 'Authorization',
  audit: 'Audit',
  notification: 'Notifications',
  personnel: 'Personnel',
};
export function allowed(service: Domain, permission: string | undefined, grants: string[]) {
  const read =
    service === 'notification' ? undefined : service === 'user' ? 'users.read' : service + '.read';
  const required = permission ?? read;
  return !required || grants.includes('*') || grants.includes(required);
}

export const label = (key: string) =>
  key.charAt(0).toUpperCase() + key.slice(1).replace(/[A-Z]/g, (c) => ' ' + c.toLowerCase());
export const profileFields = [
  'firstName',
  'lastName',
  'employeeNumber',
  'serviceNumber',
  'email',
  'phone',
  'department',
  'unit',
  'position',
  'rank',
  'branch',
  'workLocation',
  'hireDate',
  'employmentType',
  'serviceStatus',
];
