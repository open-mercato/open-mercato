import type { EntityManager } from '@mikro-orm/postgresql'
import type { CheckoutSession } from '../data/entities'
import { readStoredQuotedTotals } from './sessionView'

type SqlExecutor = Pick<EntityManager, 'execute'>

function toIso(value: Date | string | null | undefined): string | null {
  if (!value) return null
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? String(value) : date.toISOString()
}

const CLEAR_STALE_QUOTED_TOTALS_SQL = `update checkout_sessions
  set quoted_totals = null, invalidation_reason = 'cart_changed'
  where id = ? and tenant_id = ? and organization_id = ? and quoted_totals->>'cartUpdatedAt' = ?`

/**
 * §5.2 cart change: quoted totals priced against another cart version are cleared by one
 * conditional update pinned to the stale `cartUpdatedAt`, so a racing `/delivery` write that
 * stored fresh totals is never wiped. `updated_at` is left alone: a derived clear must not turn
 * the buyer's next write into a false optimistic-lock `409`. Returns the session as the buyer
 * should see it; the caller's entity is not mutated.
 */
export async function clearQuotedTotalsAfterCartChange(
  em: SqlExecutor,
  session: CheckoutSession,
  cartUpdatedAt: Date | string,
): Promise<CheckoutSession> {
  const stored = readStoredQuotedTotals(session.quotedTotals)
  if (!stored) return session
  if (toIso(stored.cartUpdatedAt) === toIso(cartUpdatedAt)) return session
  await em.execute(
    CLEAR_STALE_QUOTED_TOTALS_SQL,
    [session.id, session.tenantId, session.organizationId, stored.cartUpdatedAt],
    'run',
  )
  return { ...session, quotedTotals: null, invalidationReason: 'cart_changed' } as CheckoutSession
}
