import type { EntityManager } from '@mikro-orm/postgresql'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CustomerPurchaseApproval, type CustomerPurchaseApprovalStatus } from '../data/entities'

type Where = Record<string, unknown>

export type ApprovalIdPage = { ids: string[]; total: number }

const NEWEST_FIRST = { createdAt: 'desc', id: 'desc' } as const

// Derived expiry (spec §5.6): a `pending` row past `expires_at` is listed, filtered and ranked
// as `expired`. `databaseNow` is the database clock, read once per request.
export function livePendingWhere(databaseNow: Date): Where {
  return { status: 'pending', expiresAt: { $gt: databaseNow } }
}

function notLivePendingWhere(databaseNow: Date): Where {
  return { $or: [{ status: { $ne: 'pending' } }, { expiresAt: { $lte: databaseNow } }] }
}

export function approvalStatusWhere(status: CustomerPurchaseApprovalStatus, databaseNow: Date): Where {
  if (status === 'pending') return livePendingWhere(databaseNow)
  if (status === 'expired') {
    return { $or: [{ status: 'expired' }, { status: 'pending', expiresAt: { $lte: databaseNow } }] }
  }
  return { status }
}

export function andWhere(...parts: Where[]): Where {
  return parts.length === 1 ? parts[0] : { $and: parts }
}

async function loadIds(em: EntityManager, where: Where, limit: number, offset: number): Promise<string[]> {
  if (limit <= 0) return []
  const rows = await findWithDecryption(em, CustomerPurchaseApproval, where, {
    orderBy: NEWEST_FIRST,
    limit,
    offset,
    fields: ['id'] as const,
  })
  return rows.map((row) => row.id)
}

// One page of approval ids, live pending first, then everything else, each part newest first.
// Two counts and at most two ordered, limited id queries: rows are never ranked in memory.
export async function loadApprovalIdPage(
  em: EntityManager,
  where: Where,
  databaseNow: Date,
  page: number,
  pageSize: number,
): Promise<ApprovalIdPage> {
  const pendingWhere = andWhere(where, livePendingWhere(databaseNow))
  const otherWhere = andWhere(where, notLivePendingWhere(databaseNow))
  const pendingTotal = await em.count(CustomerPurchaseApproval, pendingWhere)
  const otherTotal = await em.count(CustomerPurchaseApproval, otherWhere)
  const offset = (page - 1) * pageSize

  const ids: string[] = []
  if (offset < pendingTotal) ids.push(...(await loadIds(em, pendingWhere, pageSize, offset)))
  if (ids.length < pageSize && offset + ids.length >= pendingTotal) {
    ids.push(...(await loadIds(em, otherWhere, pageSize - ids.length, Math.max(0, offset - pendingTotal))))
  }
  return { ids, total: pendingTotal + otherTotal }
}

// Re-reads one page by id with decryption (both decision notes) and keeps the page order.
export async function loadApprovalPageRows(
  em: EntityManager,
  where: Where,
  ids: readonly string[],
  scope: { tenantId: string; organizationId?: string | null },
): Promise<CustomerPurchaseApproval[]> {
  if (!ids.length) return []
  const rows = await findWithDecryption(em, CustomerPurchaseApproval, andWhere(where, { id: { $in: [...ids] } }), undefined, scope)
  const byId = new Map(rows.map((row) => [row.id, row]))
  return ids.map((id) => byId.get(id)).filter((row): row is CustomerPurchaseApproval => Boolean(row))
}
