import type { EntityManager } from '@mikro-orm/postgresql'
import { buildDeletePortalUserRowsStatement } from '@open-mercato/core/modules/sales/lib/quoteViewRetention'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'

const logger = createLogger('sales')

export const metadata = {
  event: 'customer_accounts.user.deleted',
  persistent: false,
  id: 'sales:erase-quote-views-on-customer-user-delete',
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function uuidOrNull(value: unknown): string | null {
  return typeof value === 'string' && UUID_PATTERN.test(value) ? value : null
}

export default async function handle(
  payload: unknown,
  ctx: { resolve: <T = unknown>(name: string) => T },
): Promise<void> {
  const data = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {}
  const customerUserId = uuidOrNull(data.id)
  const tenantId = uuidOrNull(data.tenantId)
  const organizationId = uuidOrNull(data.organizationId)
  if (!customerUserId || !tenantId || !organizationId) return

  try {
    const em = ctx.resolve<EntityManager>('em').fork()
    const result = await buildDeletePortalUserRowsStatement({ tenantId, organizationId }, [customerUserId]).execute(
      em.getKysely<Record<string, never>>(),
    )
    const row = result.rows[0]
    logger.info('sales.quote_view.portal_user_erased', {
      organizationId,
      deletedVisits: Number(row?.deleted_visits ?? 0),
      deletedObjections: Number(row?.deleted_objections ?? 0),
    })
  } catch (err) {
    logger.error('sales.quote_view.portal_user_erasure_failed', { err, organizationId })
    getTelemetryRuntime()?.reportError(err, { module: 'sales', code: 'sales.quote_view_portal_user_erasure_failed' })
  }
}
