export const ROLE_KEYS = [
  'SUPER_ADMIN',
  'OWNER',
  'ADMIN',
  'MANAGER',
  'ORDER_MANAGER',
  'CASHIER',
  'WAITER',
  'KITCHEN_STAFF',
] as const;

export type RoleKey = (typeof ROLE_KEYS)[number];

export const PERMISSIONS = [
  'platform:tenants:read',
  'platform:ai_doctor:run',
  'platform:backups:read',
  'tenant:settings:manage',
  'staff:manage',
  'menu:manage',
  'menu:stock:toggle',
  'tables:manage',
  'tables:qr:rotate',
  'orders:create',
  'orders:read',
  'orders:assign',
  'orders:serve',
  'kitchen:read',
  'kitchen:update',
  'printers:manage',
  'printers:reprint',
  'payments:read',
  'payments:refund',
  'audit:read',
] as const;

export type Permission = (typeof PERMISSIONS)[number];

export const ROLE_PERMISSION_MATRIX: Record<RoleKey, readonly Permission[]> = {
  SUPER_ADMIN: [
    'platform:tenants:read',
    'platform:ai_doctor:run',
    'platform:backups:read',
    'audit:read',
  ],
  OWNER: [
    'tenant:settings:manage',
    'staff:manage',
    'menu:manage',
    'menu:stock:toggle',
    'tables:manage',
    'tables:qr:rotate',
    'orders:create',
    'orders:read',
    'orders:assign',
    'orders:serve',
    'kitchen:read',
    'kitchen:update',
    'printers:manage',
    'printers:reprint',
    'payments:read',
    'payments:refund',
    'audit:read',
  ],
  ADMIN: [
    'tenant:settings:manage',
    'staff:manage',
    'menu:manage',
    'menu:stock:toggle',
    'tables:manage',
    'tables:qr:rotate',
    'orders:create',
    'orders:read',
    'orders:assign',
    'orders:serve',
    'kitchen:read',
    'kitchen:update',
    'printers:manage',
    'printers:reprint',
    'payments:read',
    'payments:refund',
    'audit:read',
  ],
  MANAGER: [
    'menu:manage',
    'menu:stock:toggle',
    'tables:manage',
    'tables:qr:rotate',
    'orders:create',
    'orders:read',
    'orders:assign',
    'orders:serve',
    'kitchen:read',
    'kitchen:update',
    'printers:manage',
    'printers:reprint',
    'payments:read',
    'audit:read',
  ],
  ORDER_MANAGER: [
    'menu:stock:toggle',
    'orders:create',
    'orders:read',
    'orders:assign',
    'orders:serve',
    'kitchen:read',
    'printers:reprint',
    'payments:read',
  ],
  CASHIER: [
    'menu:stock:toggle',
    'orders:create',
    'orders:read',
    'orders:assign',
    'kitchen:read',
    'printers:reprint',
    'payments:read',
  ],
  WAITER: ['orders:read', 'orders:serve', 'kitchen:read'],
  KITCHEN_STAFF: ['menu:stock:toggle', 'kitchen:read', 'kitchen:update', 'printers:reprint'],
};

export function hasPermission(role: RoleKey, permission: Permission): boolean {
  return ROLE_PERMISSION_MATRIX[role].includes(permission);
}

/**
 * Strict prepaid-only order state machine.
 * Kitchen tickets may ONLY be generated after transition to PAID (verified server-side).
 */
export const ORDER_STATUSES = [
  'DRAFT',
  'PAYMENT_PENDING',
  'PAID',
  'ACCEPTED',
  'PREPARING',
  'READY',
  'SERVED',
  'COMPLETED',
  'PAYMENT_FAILED',
  'PAYMENT_EXPIRED',
  'CANCELLED',
  'REFUND_PENDING',
  'REFUNDED',
] as const;

export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const ORDER_ALLOWED_TRANSITIONS: Record<OrderStatus, readonly OrderStatus[]> = {
  DRAFT: ['PAYMENT_PENDING', 'CANCELLED'],
  PAYMENT_PENDING: ['PAID', 'PAYMENT_FAILED', 'PAYMENT_EXPIRED', 'CANCELLED'],
  PAID: ['ACCEPTED', 'REFUND_PENDING'],
  ACCEPTED: ['PREPARING', 'REFUND_PENDING'],
  PREPARING: ['READY', 'REFUND_PENDING'],
  READY: ['SERVED'],
  SERVED: ['COMPLETED'],
  COMPLETED: ['REFUND_PENDING'],
  PAYMENT_FAILED: [],
  PAYMENT_EXPIRED: [],
  CANCELLED: [],
  REFUND_PENDING: ['REFUNDED'],
  REFUNDED: [],
};

export function canTransitionOrderStatus(from: OrderStatus, to: OrderStatus): boolean {
  return ORDER_ALLOWED_TRANSITIONS[from].includes(to);
}

export function canCreateKitchenTicket(status: OrderStatus): boolean {
  return status === 'PAID';
}

/**
 * Statuses that may ONLY be assigned by verified server-side payment webhooks / S2S checks (Phase 5).
 * Staff/admin API actions MUST NEVER transition orders into these statuses.
 */
export const ADMIN_FORBIDDEN_PAYMENT_TARGET_STATUSES: readonly OrderStatus[] = [
  'PAID',
  'PAYMENT_FAILED',
  'PAYMENT_EXPIRED',
  'REFUNDED',
] as const;

export function isServerOnlyPaymentTargetStatus(status: OrderStatus): boolean {
  return ADMIN_FORBIDDEN_PAYMENT_TARGET_STATUSES.includes(status);
}

/**
 * RBAC check for an individual admin/staff order status transition.
 * Guarantees staff cannot spoof PAID/PAYMENT_FAILED/PAYMENT_EXPIRED/REFUNDED
 * and enforces least-privilege permissions per transition.
 */
export function canRolePerformOrderTransition(
  role: RoleKey,
  from: OrderStatus,
  to: OrderStatus,
): boolean {
  if (!canTransitionOrderStatus(from, to)) return false;
  if (isServerOnlyPaymentTargetStatus(to)) return false;

  if (to === 'CANCELLED') {
    return hasPermission(role, 'orders:create') || hasPermission(role, 'tenant:settings:manage');
  }
  if (to === 'REFUND_PENDING') {
    return hasPermission(role, 'payments:refund');
  }
  if (to === 'SERVED' || to === 'COMPLETED') {
    return hasPermission(role, 'orders:serve');
  }
  if (to === 'ACCEPTED' || to === 'PREPARING' || to === 'READY') {
    return hasPermission(role, 'orders:assign') || hasPermission(role, 'kitchen:update');
  }
  return false;
}

export function getAllowedAdminOrderTransitions(from: OrderStatus, role: RoleKey): OrderStatus[] {
  return ORDER_ALLOWED_TRANSITIONS[from].filter((next) =>
    canRolePerformOrderTransition(role, from, next),
  );
}

export const PRINTER_TRANSPORTS = ['USB', 'BLUETOOTH', 'WIFI_LAN'] as const;
export type PrinterTransport = (typeof PRINTER_TRANSPORTS)[number];

export const PRINT_BRIDGE_PLATFORMS = ['WINDOWS', 'LINUX', 'MACOS', 'ANDROID', 'IOS'] as const;
export type PrintBridgePlatform = (typeof PRINT_BRIDGE_PLATFORMS)[number];

export const PRINTER_DRIVER_PROTOCOLS = [
  'ESCPOS',
  'PLAIN_TEXT',
  'STAR_PRNT',
  'NETWORK_RAW_9100',
  'IPP_PDF',
] as const;
export type PrinterDriverProtocol = (typeof PRINTER_DRIVER_PROTOCOLS)[number];

export const PRINT_JOB_STATUSES = [
  'QUEUED',
  'PROCESSING',
  'CLAIMED',
  'PRINTED',
  'FAILED',
  'CANCELLED',
] as const;
export type PrintJobStatus = (typeof PRINT_JOB_STATUSES)[number];

export const PRINT_JOB_TYPES = ['KOT', 'KOT_REPRINT', 'TEST_SLIP'] as const;
export type PrintJobType = (typeof PRINT_JOB_TYPES)[number];

export const DEVICE_HEALTH_STATUSES = ['ONLINE', 'DEGRADED', 'OFFLINE', 'UNKNOWN'] as const;
export type DeviceHealthStatus = (typeof DEVICE_HEALTH_STATUSES)[number];

export const BACKUP_STORAGE_MODES = ['local_encrypted', 's3_compatible_tbd'] as const;
export type BackupStorageMode = (typeof BACKUP_STORAGE_MODES)[number];
