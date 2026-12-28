import type { OrderStatus } from '../../../shared/constants/domain.ts';
import type {
  KdsTicketAction,
  KdsTicketDbStatus,
  KdsTicketStage,
} from '../../../shared/types/contracts.ts';

export const KDS_VISIBLE_ORDER_STATUSES: readonly ('PAID' | 'ACCEPTED' | 'PREPARING' | 'READY')[] = [
  'PAID',
  'ACCEPTED',
  'PREPARING',
  'READY',
] as const;

export function isKdsEligibleOrderStatus(
  status: OrderStatus,
): status is 'PAID' | 'ACCEPTED' | 'PREPARING' | 'READY' {
  return (
    status === 'PAID' ||
    status === 'ACCEPTED' ||
    status === 'PREPARING' ||
    status === 'READY'
  );
}

export function mapOrderStatusToKdsStage(
  status: 'PAID' | 'ACCEPTED' | 'PREPARING' | 'READY',
): KdsTicketStage {
  switch (status) {
    case 'PAID':
      return 'NEW';
    case 'ACCEPTED':
      return 'ACCEPTED';
    case 'PREPARING':
      return 'PREPARING';
    case 'READY':
      return 'READY';
  }
}

export function mapOrderStatusToTicketDbStatus(status: OrderStatus): KdsTicketDbStatus {
  switch (status) {
    case 'PAID':
    case 'ACCEPTED':
      return 'QUEUED';
    case 'PREPARING':
      return 'PREPARING';
    case 'READY':
      return 'READY';
    default:
      return 'BUMPED';
  }
}

export interface KdsActionRule {
  requiredFromStatus: 'PAID' | 'ACCEPTED' | 'PREPARING';
  targetOrderStatus: 'ACCEPTED' | 'PREPARING' | 'READY';
  targetTicketStatus: 'QUEUED' | 'PREPARING' | 'READY';
  auditAction: 'KDS_TICKET_ACCEPTED' | 'KDS_TICKET_PREPARING' | 'KDS_TICKET_READY';
  defaultReason: string;
}

const KDS_ACTION_RULES: Record<KdsTicketAction, KdsActionRule> = {
  ACCEPT: {
    requiredFromStatus: 'PAID',
    targetOrderStatus: 'ACCEPTED',
    targetTicketStatus: 'QUEUED',
    auditAction: 'KDS_TICKET_ACCEPTED',
    defaultReason: 'Accepted on Kitchen Display System (KDS)',
  },
  START_PREPARING: {
    requiredFromStatus: 'ACCEPTED',
    targetOrderStatus: 'PREPARING',
    targetTicketStatus: 'PREPARING',
    auditAction: 'KDS_TICKET_PREPARING',
    defaultReason: 'Preparation started on Kitchen Display System (KDS)',
  },
  MARK_READY: {
    requiredFromStatus: 'PREPARING',
    targetOrderStatus: 'READY',
    targetTicketStatus: 'READY',
    auditAction: 'KDS_TICKET_READY',
    defaultReason: 'Marked READY on Kitchen Display System (KDS)',
  },
};

export function getKdsActionRule(action: KdsTicketAction): KdsActionRule {
  return KDS_ACTION_RULES[action];
}

export function buildKotNumber(orderNumber: string): string {
  const cleaned = orderNumber.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 48);
  return `KOT-${cleaned}`;
}

export function computeKdsTiming(params: {
  createdAtIso: string;
  readyAtIso: string | null;
  defaultPrepMinutes: number;
  nowMs: number;
  orderStatus: 'PAID' | 'ACCEPTED' | 'PREPARING' | 'READY';
}): { elapsedSeconds: number; isDelayed: boolean } {
  const createdMs = Date.parse(params.createdAtIso);
  const referenceMs =
    params.orderStatus === 'READY' && params.readyAtIso
      ? Date.parse(params.readyAtIso)
      : params.nowMs;
  const elapsedSeconds =
    Number.isFinite(createdMs) && Number.isFinite(referenceMs)
      ? Math.max(0, Math.floor((referenceMs - createdMs) / 1000))
      : 0;
  const safePrepMinutes =
    Number.isFinite(params.defaultPrepMinutes) && params.defaultPrepMinutes > 0
      ? params.defaultPrepMinutes
      : 15;
  const isDelayed =
    params.orderStatus !== 'READY' && elapsedSeconds >= safePrepMinutes * 60;
  return { elapsedSeconds, isDelayed };
}
