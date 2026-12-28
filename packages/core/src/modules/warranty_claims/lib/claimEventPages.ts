import type { EntityManager } from '@mikro-orm/postgresql'
import { z } from 'zod'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { WarrantyClaimScope } from '../commands/shared'
import { WarrantyClaimEvent } from '../data/entities'

const cursorSchema = z.string().max(80).refine((value) => {
  const parts = value.split('~')
  return parts.length === 2 && z.string().datetime().safeParse(parts[0]).success && z.string().uuid().safeParse(parts[1]).success
})

export const eventListQuerySchema = z.object({
  claimId: z.string().uuid(),
  pageSize: z.coerce.number().int().min(1).max(100).optional(),
  cursor: cursorSchema.optional(),
})

const newestFirst = { createdAt: 'DESC', id: 'DESC' } as const

export async function listClaimEvents(
  em: EntityManager,
  scope: WarrantyClaimScope,
  query: z.infer<typeof eventListQuerySchema>,
  audience: 'staff' | 'customer',
) {
  const where = {
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    claim: query.claimId,
    ...(audience === 'customer' ? { visibility: 'customer' as const } : {}),
  }
  // Existing integrations expect the entire timeline in chronological order.
  if (!query.pageSize && !query.cursor) {
    const events = await findWithDecryption(em, WarrantyClaimEvent, where, { orderBy: { createdAt: 'ASC', id: 'ASC' } }, scope)
    return { events }
  }

  const size = query.pageSize ?? 50
  const [timestamp, id] = query.cursor?.split('~') ?? []
  const createdAt = timestamp ? new Date(timestamp) : null
  const rows = await findWithDecryption(
    em,
    WarrantyClaimEvent,
    {
      ...where,
      ...(createdAt && id ? {
        $or: [{ createdAt: { $lt: createdAt } }, { createdAt, id: { $lt: id } }],
      } : {}),
    },
    { orderBy: newestFirst, limit: size + 1 },
    scope,
  )
  const events = rows.slice(0, size).reverse()
  const oldest = events[0]
  const nextCursor = rows.length > size && oldest ? `${oldest.createdAt.toISOString()}~${oldest.id}` : null
  return { events, nextCursor }
}

// The tracker needs the latest transition for each relevant outcome, even if
// thousands of comments separate a rejection from closure or from this page.
export async function loadClaimEndingTransitions(
  em: EntityManager,
  scope: WarrantyClaimScope,
  claimId: string,
  status: string,
  audience: 'staff' | 'customer',
) {
  const targets = status === 'closed' ? ['rejected', 'closed'] : [status]
  const transitions = await Promise.all(targets.map(async (to) => {
    const event = await findOneWithDecryption(
      em,
      WarrantyClaimEvent,
      {
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        claim: claimId,
        ...(audience === 'customer' ? { visibility: 'customer' as const } : {}),
        kind: 'status_changed',
        payload: { to },
      },
      { orderBy: newestFirst, fields: ['id', 'payload', 'createdAt'] },
      scope,
    )
    if (!event) return null
    const from = typeof event.payload?.from === 'string' ? event.payload.from : null
    return { kind: 'status_changed', payload: { from, to }, createdAt: event.createdAt.toISOString() }
  }))
  return transitions.filter((event) => event !== null)
}

export async function loadPortalEndingTransitions(
  em: EntityManager,
  scope: WarrantyClaimScope,
  claimId: string,
  status: string,
) {
  return loadClaimEndingTransitions(em, scope, claimId, status, 'customer')
}
