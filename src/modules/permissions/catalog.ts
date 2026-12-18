// D-029 canonical permission catalog (owner-approved 2026-12-18 for dev & isolated testing).
export const OWNER_ROLE_NAME = 'Business Owner' as const;
export const ADMIN_ROLE_NAME = 'Business Admin' as const;
export const MANAGER_ROLE_NAME = 'Manager' as const;
export const STAFF_ROLE_NAME = 'Staff' as const;

export const SYSTEM_ROLE_NAMES = new Set<string>([
  OWNER_ROLE_NAME,
  ADMIN_ROLE_NAME,
  MANAGER_ROLE_NAME,
  STAFF_ROLE_NAME,
]);

export interface PermissionMeta {
  readonly code: TenantPermissionCode;
  readonly category: 'business' | 'staff' | 'roles' | 'audit';
  readonly description: string;
  readonly delegation: string;
}

export const ACTIVE_TENANT_PERMISSION_CODES = [
  'business.switch',
  'business.read',
  'business.update',
  'staff.read',
  'staff.invite',
  'staff.manage',
  'staff.suspend',
  'roles.read',
  'roles.manage',
  'audit.read',
] as const;

export type TenantPermissionCode = (typeof ACTIVE_TENANT_PERMISSION_CODES)[number];

export const ACTIVE_PERMISSION_SET = new Set<string>(ACTIVE_TENANT_PERMISSION_CODES);

export const ACTIVE_TENANT_PERMISSIONS: readonly PermissionMeta[] = Object.freeze([
  {
    code: 'business.switch',
    category: 'business',
    description: 'Enter and resolve active context for an eligible business.',
    delegation: 'Delegable within caller ceiling.',
  },
  {
    code: 'business.read',
    category: 'business',
    description: 'Read current business profile, status and settings.',
    delegation: 'Delegable within caller ceiling.',
  },
  {
    code: 'business.update',
    category: 'business',
    description: 'Update authorized business name and timezone with optimistic concurrency.',
    delegation: 'Delegable within caller ceiling.',
  },
  {
    code: 'staff.read',
    category: 'staff',
    description: 'List and view business members and their assigned roles.',
    delegation: 'Delegable within caller ceiling.',
  },
  {
    code: 'staff.invite',
    category: 'staff',
    description: 'Create, list, resend and revoke staff invitations within caller ceiling.',
    delegation: 'Delegable; invited role must be a subset of caller permissions.',
  },
  {
    code: 'staff.manage',
    category: 'staff',
    description: 'Assign and remove delegated non-owner roles on business members.',
    delegation: 'Delegable; cannot modify Owners, self or out-of-ceiling roles.',
  },
  {
    code: 'staff.suspend',
    category: 'staff',
    description: 'Suspend, reactivate or revoke non-owner memberships.',
    delegation: 'Delegable; cannot modify Owners, self or the last active Owner.',
  },
  {
    code: 'roles.read',
    category: 'roles',
    description: 'List tenant roles and inspect the eligible permission ceiling.',
    delegation: 'Delegable within caller ceiling.',
  },
  {
    code: 'roles.manage',
    category: 'roles',
    description: 'Create, update and archive custom tenant roles within caller ceiling.',
    delegation: 'Delegable; cannot modify Business Owner or grant outside ceiling.',
  },
  {
    code: 'audit.read',
    category: 'audit',
    description: 'Read redacted append-only tenant audit events.',
    delegation: 'Delegable only by an existing holder (Owner by default).',
  },
]);

export const DEFAULT_ROLE_GRANTS: Readonly<Record<string, readonly TenantPermissionCode[]>> =
  Object.freeze({
    [OWNER_ROLE_NAME]: [...ACTIVE_TENANT_PERMISSION_CODES],
    [ADMIN_ROLE_NAME]: [
      'business.switch',
      'business.read',
      'business.update',
      'staff.read',
      'staff.invite',
      'staff.manage',
      'staff.suspend',
      'roles.read',
    ],
    [MANAGER_ROLE_NAME]: ['business.switch', 'business.read'],
    [STAFF_ROLE_NAME]: ['business.switch', 'business.read'],
  });

export function isOwnerRoleName(name: string): boolean {
  return name.trim().toLowerCase() === OWNER_ROLE_NAME.toLowerCase();
}

export function isSystemRoleName(name: string): boolean {
  const normalized = name.trim().toLowerCase();
  for (const sys of SYSTEM_ROLE_NAMES) if (sys.toLowerCase() === normalized) return true;
  return false;
}

export function isSubset(required: Iterable<string>, granted: ReadonlySet<string>): boolean {
  for (const code of required) if (!granted.has(code)) return false;
  return true;
}
