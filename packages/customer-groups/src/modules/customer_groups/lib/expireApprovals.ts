import type { EntityManager } from '@mikro-orm/postgresql'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { CustomerPurchaseApproval } from '../data/entities'
import {
  CUSTOMER_PURCHASE_APPROVALS_TABLE,
  buildApprovalEvent,
  emitPendingApprovalEvents,
} from '../services/customerPurchaseApprovalService'
import { createApprovalAudienceCache, type PortalApprovalRbac } from './approvalPortalAudience'

// The hourly `expire-approvals` job (spec §11, §6.6). Per tenant, in batches of 200, each
// batch is one compare-and-set statement on `status = 'pending' and expires_at <= now()`
// with the database clock; a row a concurrent decision or withdrawal won no longer matches
// and is not returned. Exactly the returned rows emit `approval.expired`. An emit failure is
// reported and the loop continues: the row is already expired and derived expiry keeps
// every read right. Safe to re-run. The portal audience is cached per company for the tick.
export const EXPIRE_APPROVALS_BATCH_SIZE = 200
export const EXPIRE_APPROVALS_MAX_PAGES = 1000

const logger = createLogger('customer_groups').child({ component: 'expire-approvals' })

export type ExpireApprovalsResult = { expiredCount: number; emitFailures: number }

export async function expirePendingApprovals(input: {
  em: EntityManager
  rbac: PortalApprovalRbac | null
  tenantId: string
}): Promise<ExpireApprovalsResult> {
  const { em, rbac, tenantId } = input
  let expiredCount = 0
  let emitFailures = 0
  const audienceCache = createApprovalAudienceCache()

  for (let page = 0; page < EXPIRE_APPROVALS_MAX_PAGES; page += 1) {
    const rows = await em.execute<Array<{ id: string }>>(
      `update ${CUSTOMER_PURCHASE_APPROVALS_TABLE}
          set status = 'expired', decided_at = now(), updated_at = now()
        where tenant_id = ? and status = 'pending' and expires_at <= now()
          and id in (
            select id from ${CUSTOMER_PURCHASE_APPROVALS_TABLE}
              where tenant_id = ? and status = 'pending' and expires_at <= now()
              order by expires_at, id
              limit ${EXPIRE_APPROVALS_BATCH_SIZE}
              for update skip locked
          )
        returning id`,
      [tenantId, tenantId],
    )
    if (!rows.length) break
    expiredCount += rows.length

    const expired = await findWithDecryption(
      em,
      CustomerPurchaseApproval,
      { tenantId, id: { $in: rows.map((row) => row.id) } },
      { refresh: true, orderBy: { id: 'asc' } },
      { tenantId },
    )
    for (const row of expired) {
      try {
        await emitPendingApprovalEvents(
          [buildApprovalEvent('customer_groups.approval.expired', row, { actorType: 'system', actorId: null })],
          { em, rbac, cache: audienceCache },
        )
      } catch (error) {
        emitFailures += 1
        logger.error('customer_groups:expire-approvals failed to emit approval.expired', {
          tenantId,
          approvalId: row.id,
          err: error,
        })
        getTelemetryRuntime()?.reportError(error, {
          module: 'customer_groups',
          code: 'customer_groups.expire_approvals.emit_failed',
        })
      }
    }

    if (rows.length < EXPIRE_APPROVALS_BATCH_SIZE) break
  }

  return { expiredCount, emitFailures }
}
