import type { EntityManager } from '@mikro-orm/postgresql'
import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import { moneyFromColumns } from '@open-mercato/shared/lib/db/moneyColumns'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { compareMoney, moneyEquals, snapshotMoney } from '@open-mercato/shared/lib/money'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { z } from 'zod'
import { CustomerCreditAccount } from '../data/entities'
import { createCreditLimitExceededNotification } from '../lib/creditNotifications'
import { CUSTOMER_GROUPS_CREDIT_EXPOSURE_AUDIT_QUEUE } from '../lib/queues'
import { restoreExposure, type CommerceScope } from '../services/customerCreditService'

const logger = createLogger('customer_groups').child({ component: 'credit-exposure-audit-worker' })

export const CREDIT_EXPOSURE_AUDIT_PAGE_SIZE = 200

export type CreditExposureAuditPayload = {
  scope?: { tenantId?: string | null; organizationId?: string | null }
}

export const metadata: WorkerMeta = {
  queue: CUSTOMER_GROUPS_CREDIT_EXPOSURE_AUDIT_QUEUE,
  id: 'customer_groups:credit-exposure-audit',
  concurrency: 1,
}

type HandlerContext = JobContext & {
  resolve: <T = unknown>(name: string) => T
}

type LedgerSnapshot = { total: string; latestBalances: string[] }

type AuditCounts = { accountsChecked: number; driftCount: number; overLimitCount: number }

const payloadSchema = z.object({
  scope: z.object({ tenantId: z.uuid(), organizationId: z.uuid() }),
})

// Sum and latest balances come from one statement, so they share one snapshot: a
// reservation committing during the audit can never be read as drift. Entries written in
// the same millisecond tie on `created_at` and a random uuid does not order them, so every
// balance at the latest `created_at` is a candidate.
async function readLedgerSnapshots(
  em: EntityManager,
  scope: CommerceScope,
  creditAccountIds: string[],
): Promise<Map<string, LedgerSnapshot>> {
  const placeholders = creditAccountIds.map(() => '?').join(', ')
  const rows = await em.execute<Array<{ credit_account_id: string; total: string | null; latest_balances: string[] | null }>>(
    `select credit_account_id,
            coalesce(sum(amount_amount), 0)::text as total,
            array_agg(balance_after_amount::text) filter (where created_at = latest_created_at) as latest_balances
       from (
         select credit_account_id, amount_amount, balance_after_amount, created_at,
                max(created_at) over (partition by credit_account_id) as latest_created_at
           from customer_credit_ledger_entries
          where tenant_id = ? and organization_id = ? and credit_account_id in (${placeholders})
       ) entries
      group by credit_account_id`,
    [scope.tenantId, scope.organizationId, ...creditAccountIds],
  )
  const snapshots = new Map<string, LedgerSnapshot>()
  for (const row of rows) {
    snapshots.set(row.credit_account_id, { total: row.total ?? '0', latestBalances: row.latest_balances ?? [] })
  }
  return snapshots
}

async function auditAccount(
  ctx: HandlerContext,
  em: EntityManager,
  scope: CommerceScope,
  account: CustomerCreditAccount,
  snapshot: LedgerSnapshot,
  counts: AuditCounts,
): Promise<void> {
  const exposure = restoreExposure(account, snapshot.total)
  const drifting = !snapshot.latestBalances.some((balance) => moneyEquals(restoreExposure(account, balance), exposure))
  if (!drifting) return

  counts.driftCount += 1
  const attributes = { tenantId: scope.tenantId, organizationId: scope.organizationId, creditAccountId: account.id }
  logger.warn('Credit exposure drift: the ledger balance differs from the recomputed exposure', attributes)
  reportTelemetryError(new Error('[internal] customer_groups credit exposure drift'), {
    module: 'customer_groups',
    code: 'customer_groups.credit_exposure_drift',
    attributes,
  })

  const creditLimit = moneyFromColumns(account.creditLimit)
  if (compareMoney(exposure, creditLimit) <= 0) return
  counts.overLimitCount += 1
  await createCreditLimitExceededNotification(ctx, em, scope, {
    reason: 'audit',
    creditAccountId: account.id,
    customerId: account.customerId,
    currencyCode: creditLimit.currency.code,
    exposure: snapshotMoney(exposure).amount,
    creditLimit: snapshotMoney(creditLimit).amount,
  })
}

export default async function handle(job: QueuedJob<CreditExposureAuditPayload>, ctx: HandlerContext): Promise<void> {
  const parsed = payloadSchema.safeParse(job?.payload ?? {})
  if (!parsed.success) {
    logger.warn('customer_groups:credit-exposure-audit skipping job: payload has no tenant and organization scope')
    reportTelemetryError(new Error('[internal] credit exposure audit job without a tenant and organization scope'), {
      module: 'customer_groups',
      code: 'customer_groups.credit_exposure_audit_invalid_payload',
    })
    return
  }
  const scope = parsed.data.scope
  const counts: AuditCounts = { accountsChecked: 0, driftCount: 0, overLimitCount: 0 }

  try {
    const em = ctx.resolve<EntityManager>('em').fork()
    let cursor: string | null = null
    for (;;) {
      const accounts: CustomerCreditAccount[] = await findWithDecryption(
        em,
        CustomerCreditAccount,
        {
          tenantId: scope.tenantId,
          organizationId: scope.organizationId,
          deletedAt: null,
          ...(cursor ? { id: { $gt: cursor } } : {}),
        },
        { orderBy: { id: 'asc' }, limit: CREDIT_EXPOSURE_AUDIT_PAGE_SIZE },
        scope,
      )
      if (!accounts.length) break

      const snapshots = await readLedgerSnapshots(em, scope, accounts.map((account) => account.id))
      for (const account of accounts) {
        counts.accountsChecked += 1
        const snapshot = snapshots.get(account.id)
        if (!snapshot) continue
        try {
          await auditAccount(ctx, em, scope, account, snapshot, counts)
        } catch (error) {
          const attributes = { tenantId: scope.tenantId, organizationId: scope.organizationId, creditAccountId: account.id }
          logger.error('Credit exposure audit failed for an account', { ...attributes, err: error })
          reportTelemetryError(error, {
            module: 'customer_groups',
            code: 'customer_groups.credit_exposure_audit_account_failed',
            attributes,
          })
        }
      }

      if (accounts.length < CREDIT_EXPOSURE_AUDIT_PAGE_SIZE) break
      cursor = accounts[accounts.length - 1].id
      em.clear()
    }
  } catch (error) {
    logger.error('customer_groups:credit-exposure-audit run failed', { ...scope, ...counts, err: error })
    reportTelemetryError(error, {
      module: 'customer_groups',
      code: 'customer_groups.credit_exposure_audit_failed',
      attributes: { tenantId: scope.tenantId, organizationId: scope.organizationId },
    })
    throw error
  }

  logger.info('customer_groups:credit-exposure-audit finished', { ...scope, ...counts })
}
