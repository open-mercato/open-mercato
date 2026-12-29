import type { EntityManager } from '@mikro-orm/postgresql'
import type { Generated } from 'kysely'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { emailHashLookupValues } from '@open-mercato/core/modules/auth/lib/emailHash'
import { EMAIL_THREAD_SUMMARY_ENTITY_TYPE, normalizeEmailAddress } from './emailThreadSummary'

const logger = createLogger('customers').child({ component: 'email-thread-summary' })

type EmailThreadSummaryDatabase = {
  customer_email_thread_summaries: {
    id: Generated<string>
    tenant_id: string
    organization_id: string
    entity_id: string
  }
  customer_email_thread_summary_epochs: {
    id: Generated<string>
    tenant_id: string
    epoch: number
    created_at: Date
    updated_at: Date
  }
  entity_indexes: {
    entity_type: string
    tenant_id: string | null
    organization_id: string | null
  }
}

export type EmailThreadSummaryScope = {
  tenantId: string
  /** Omitted for a tenant-wide scope. */
  organizationId?: string | null
}

export type EmailThreadSummaryEventBus = {
  emitEvent(event: string, payload: Record<string, unknown>, options?: Record<string, unknown>): Promise<void>
}

/** The tenant's erasure epoch; 0 when the tenant has no row yet. */
export async function readSummaryEpoch(em: EntityManager, tenantId: string): Promise<number> {
  const row = await em
    .getKysely<EmailThreadSummaryDatabase>()
    .selectFrom('customer_email_thread_summary_epochs')
    .select('epoch')
    .where('tenant_id', '=', tenantId)
    .executeTakeFirst()
  return row?.epoch ?? 0
}

/**
 * Creates the tenant's epoch row when missing and takes a share lock on it.
 * MUST run inside the transaction that inserts the summary: the lock makes a
 * concurrent erasure wait, or makes this transaction see the bumped epoch.
 */
export async function lockSummaryEpoch(transactionalEm: EntityManager, tenantId: string): Promise<number> {
  const db = transactionalEm.getKysely<EmailThreadSummaryDatabase>()
  const now = new Date()
  await db
    .insertInto('customer_email_thread_summary_epochs')
    .values({ tenant_id: tenantId, epoch: 0, created_at: now, updated_at: now })
    .onConflict((conflict) => conflict.column('tenant_id').doNothing())
    .execute()
  const row = await db
    .selectFrom('customer_email_thread_summary_epochs')
    .select('epoch')
    .where('tenant_id', '=', tenantId)
    .forShare()
    .executeTakeFirstOrThrow()
  return row.epoch
}

export async function countEmailThreadSummaries(em: EntityManager, scope: EmailThreadSummaryScope): Promise<number> {
  let query = em
    .getKysely<EmailThreadSummaryDatabase>()
    .selectFrom('customer_email_thread_summaries')
    .select((expression) => expression.fn.countAll<string>().as('total'))
    .where('tenant_id', '=', scope.tenantId)
  if (scope.organizationId) query = query.where('organization_id', '=', scope.organizationId)
  const row = await query.executeTakeFirst()
  return Number(row?.total ?? 0)
}

/**
 * Bumps the tenant's erasure epoch and deletes every summary in the scope in
 * one transaction. A generation that read its epoch before this commit can no
 * longer store its result.
 */
export async function bumpEpochAndPurgeEmailThreadSummaries(
  em: EntityManager,
  scope: EmailThreadSummaryScope,
): Promise<number> {
  return em.transactional(async (transactionalEm) => {
    const db = transactionalEm.getKysely<EmailThreadSummaryDatabase>()
    const now = new Date()
    await db
      .insertInto('customer_email_thread_summary_epochs')
      .values({ tenant_id: scope.tenantId, epoch: 1, created_at: now, updated_at: now })
      .onConflict((conflict) =>
        conflict.column('tenant_id').doUpdateSet((expression) => ({
          epoch: expression('customer_email_thread_summary_epochs.epoch', '+', 1),
          updated_at: now,
        })),
      )
      .execute()
    let removal = db.deleteFrom('customer_email_thread_summaries').where('tenant_id', '=', scope.tenantId)
    if (scope.organizationId) removal = removal.where('organization_id', '=', scope.organizationId)
    const result = await removal.executeTakeFirst()
    return Number(result.numDeletedRows ?? 0)
  })
}

export async function deleteEmailThreadSummariesForEntity(
  em: EntityManager,
  scope: { tenantId: string; organizationId: string; entityId: string },
): Promise<number> {
  const result = await em
    .getKysely<EmailThreadSummaryDatabase>()
    .deleteFrom('customer_email_thread_summaries')
    .where('tenant_id', '=', scope.tenantId)
    .where('organization_id', '=', scope.organizationId)
    .where('entity_id', '=', scope.entityId)
    .executeTakeFirst()
  return Number(result.numDeletedRows ?? 0)
}

/**
 * Summaries are never wanted in the query index, but a full reindex can still
 * write their (encrypted) docs there. Emits one purge per organization that
 * actually holds such docs, and nothing otherwise. Call only after the
 * transaction that removed the rows has committed. Fail-soft: the index is a
 * derived store and its absence must not fail an erasure or a delete.
 */
export async function emitEmailThreadSummaryIndexPurge(
  em: EntityManager,
  eventBus: EmailThreadSummaryEventBus | null,
  scope: EmailThreadSummaryScope,
): Promise<number> {
  if (!eventBus) return 0
  try {
    let query = em
      .getKysely<EmailThreadSummaryDatabase>()
      .selectFrom('entity_indexes')
      .select('organization_id')
      .distinct()
      .where('entity_type', '=', EMAIL_THREAD_SUMMARY_ENTITY_TYPE)
      .where('tenant_id', '=', scope.tenantId)
    if (scope.organizationId) query = query.where('organization_id', '=', scope.organizationId)
    const rows = await query.execute()
    for (const row of rows) {
      await eventBus.emitEvent(
        'query_index.purge',
        {
          entityType: EMAIL_THREAD_SUMMARY_ENTITY_TYPE,
          tenantId: scope.tenantId,
          organizationId: row.organization_id,
        },
        { persistent: true, tenantId: scope.tenantId, organizationId: row.organization_id },
      )
    }
    return rows.length
  } catch (error) {
    const errorName = error instanceof Error ? error.name : 'unknown'
    logger.warn('Email thread summary index purge was not emitted', { errorName, tenantId: scope.tenantId })
    getTelemetryRuntime()?.reportError(new Error('[internal] email_thread_summary_index_purge_failed'), {
      module: 'customers',
      code: 'customers.email_thread_summary_index_purge_failed',
      attributes: { errorName },
    })
    return 0
  }
}

/**
 * Tenant users keyed by normalized email address, for the addresses given.
 * `User.email` is encrypted per row, so the match goes through the `email_hash`
 * blind index. Only ids are read; no name or address is returned.
 */
export async function resolveStaffUserIdsByEmail(
  em: EntityManager,
  scope: { tenantId: string; organizationId: string | null },
  addresses: ReadonlyArray<string | null | undefined>,
): Promise<Map<string, string>> {
  const addressByHash = new Map<string, string>()
  for (const raw of addresses) {
    const address = normalizeEmailAddress(raw)
    if (!address) continue
    for (const hash of emailHashLookupValues(address)) addressByHash.set(hash, address)
  }
  const staffUserIdByEmail = new Map<string, string>()
  if (addressByHash.size === 0) return staffUserIdByEmail
  const users = await findWithDecryption(
    em,
    User,
    { emailHash: { $in: Array.from(addressByHash.keys()) }, tenantId: scope.tenantId, deletedAt: null },
    { fields: ['id', 'emailHash'] },
    scope,
  )
  for (const user of users) {
    const address = user.emailHash ? addressByHash.get(user.emailHash) : undefined
    if (address && !staffUserIdByEmail.has(address)) staffUserIdByEmail.set(address, user.id)
  }
  return staffUserIdByEmail
}

type CleanupPayload = {
  entityId?: string | null
  interactionType?: string | null
  tenantId?: string | null
  organizationId?: string | null
}

type CleanupContext = {
  resolve<T = unknown>(name: string): T
  eventScope?: Readonly<{ tenantId: string | null; organizationId?: string | null }>
}

/**
 * Shared handler of the two cleanup subscribers: removes every stored summary
 * of the CRM record named by `payload.entityId`. Idempotent.
 */
export async function cleanupEmailThreadSummariesForEntity(
  payload: CleanupPayload,
  ctx: CleanupContext,
): Promise<void> {
  const tenantId = ctx.eventScope?.tenantId ?? payload?.tenantId ?? null
  const organizationId = ctx.eventScope?.organizationId ?? payload?.organizationId ?? null
  const entityId = payload?.entityId ?? null
  if (!tenantId || !organizationId || !entityId) return
  const em = ctx.resolve<EntityManager>('em')
  const removed = await deleteEmailThreadSummariesForEntity(em, { tenantId, organizationId, entityId })
  if (removed === 0) return
  let eventBus: EmailThreadSummaryEventBus | null = null
  try {
    eventBus = ctx.resolve<EmailThreadSummaryEventBus>('eventBus')
  } catch (error) {
    const errorName = error instanceof Error ? error.name : 'unknown'
    logger.warn('Email thread summary cleanup could not resolve the event bus', { errorName, tenantId })
    getTelemetryRuntime()?.reportError(new Error('[internal] email_thread_summary_event_bus_unavailable'), {
      module: 'customers',
      code: 'customers.email_thread_summary_event_bus_unavailable',
      attributes: { errorName },
    })
    eventBus = null
  }
  await emitEmailThreadSummaryIndexPurge(em, eventBus, { tenantId, organizationId })
}
