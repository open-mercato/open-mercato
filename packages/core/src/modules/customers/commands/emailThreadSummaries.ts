import type { EntityManager } from '@mikro-orm/postgresql'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { lockLiveEntityReference, scopedLiveRecordCheck } from '@open-mercato/shared/lib/entities/reference-lock'
import { ensureEncryptionMapFields, invalidateEncryptionMapScopes } from '@open-mercato/shared/lib/encryption/maps'
import { isTenantDataEncryptionEnabled } from '@open-mercato/shared/lib/encryption/toggles'
import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { CustomerEmailThreadSummary } from '../data/entities'
import {
  emailThreadSummaryCreateCommandSchema,
  type EmailThreadSummaryCreateCommandInput,
} from '../data/validators'
import { emailThreadSummaryEncryptionMap } from '../encryption'
import { EMAIL_THREAD_SUMMARY_ENTITY_TYPE, EMAIL_THREAD_SUMMARY_RESOURCE_KIND } from '../lib/emailThreadSummary'
import { lockSummaryEpoch } from '../lib/emailThreadSummaryStore'
import { ensureOrganizationScope, ensureTenantScope } from './shared'

const logger = createLogger('customers')

export const EMAIL_THREAD_SUMMARY_CREATE_COMMAND_ID = 'customers.email_thread_summaries.create'

export type EmailThreadSummaryCreateRefusal = 'stale' | 'encryption_unavailable'

/**
 * Deliberately ids and flags only. The command bus keeps every command result
 * in its operation store, so the summary text and the sentiment never appear
 * here; the route answers from the model output it already holds.
 */
export type EmailThreadSummaryCreateResult = {
  id: string | null
  inserted: boolean
  reason?: EmailThreadSummaryCreateRefusal
}

const POSTGRES_UNIQUE_VIOLATION = '23505'
const CONTENTION_CODES: ReadonlySet<string> = new Set(['40001', '40P01', '55P03'])

function readErrorCode(error: unknown): string | null {
  if (typeof error !== 'object' || error === null) return null
  const code: unknown = Reflect.get(error, 'code')
  return typeof code === 'string' ? code : null
}

function reportEncryptionMapFailure(error: unknown): void {
  const errorName = error instanceof Error ? error.name : 'unknown'
  const code = readErrorCode(error)
  logger.warn('Email thread summary encryption map could not be written', { errorName, code })
  getTelemetryRuntime()?.reportError(new Error('[internal] email_thread_summary_encryption_map_failed'), {
    module: 'customers',
    code: 'customers.email_thread_summary_encryption_map_failed',
    attributes: { errorName, code: code ?? undefined },
  })
}

/**
 * Makes sure the tenant's encryption map covers `summary` before the insert.
 * Maps are read from the `encryption_maps` table, so a tenant created before
 * this entity existed has none until the backfill migration or this self-heal
 * writes it. Returns false only when tenant encryption is on, the tenant uses
 * it, and the map still cannot be verified: storing then would be plaintext.
 */
async function ensureSummaryEncryptionMap(
  ctx: CommandRuntimeContext,
  em: EntityManager,
  scope: { tenantId: string; organizationId: string },
): Promise<boolean> {
  if (!isTenantDataEncryptionEnabled()) return true
  const encryptionService = tryResolve<TenantDataEncryptionService>(ctx.container, 'tenantEncryptionService')
  if (!encryptionService) return true

  const readFields = (entityId: string) =>
    encryptionService.getEncryptedFieldNames(entityId, scope.tenantId, scope.organizationId, {
      ignoreRuntimeHealth: true,
      em,
    })
  const coversSummary = (fields: readonly string[]) => fields.includes('summary')

  if (coversSummary(await readFields(EMAIL_THREAD_SUMMARY_ENTITY_TYPE))) return true

  const tenantMaps = await em.getConnection().execute<Array<{ exists?: unknown }>>(
    `select 1 as exists from "encryption_maps"
     where "is_active" = true and "deleted_at" is null
       and "tenant_id" is not distinct from ?
       and ("organization_id" = ? or "organization_id" is null)
     limit 1`,
    [scope.tenantId, scope.organizationId],
  )
  if (!Array.isArray(tenantMaps) || tenantMaps.length === 0) return true

  try {
    const materializedScopes = await ensureEncryptionMapFields(em, {
      entityId: EMAIL_THREAD_SUMMARY_ENTITY_TYPE,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      fields: emailThreadSummaryEncryptionMap.fields,
    })
    await invalidateEncryptionMapScopes(encryptionService, materializedScopes)
  } catch (error) {
    reportEncryptionMapFailure(error)
    return false
  }
  return coversSummary(await readFields(EMAIL_THREAD_SUMMARY_ENTITY_TYPE))
}

const createEmailThreadSummaryCommand: CommandHandler<
  EmailThreadSummaryCreateCommandInput,
  EmailThreadSummaryCreateResult
> = {
  id: EMAIL_THREAD_SUMMARY_CREATE_COMMAND_ID,

  async execute(rawInput, ctx) {
    const parsed = emailThreadSummaryCreateCommandSchema.parse(rawInput)
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)

    // Fork: em.transactional() copies the parent's identity map into the commit and merges the new row back, so the request EntityManager stays out of both.
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const scope = { tenantId: parsed.tenantId, organizationId: parsed.organizationId }

    if (!(await ensureSummaryEncryptionMap(ctx, em, scope))) {
      return { id: null, inserted: false, reason: 'encryption_unavailable' }
    }

    try {
      const id = await em.transactional(async (transactionalEm) => {
        const live = await lockLiveEntityReference(
          transactionalEm,
          { ...scope, entityId: 'customers:customer_entity', recordId: parsed.entityId },
          scopedLiveRecordCheck('customer_entities'),
        )
        if (!live) return null
        const currentEpoch = await lockSummaryEpoch(transactionalEm, parsed.tenantId)
        if (currentEpoch !== parsed.expectedEpoch) return null
        const created = transactionalEm.create(CustomerEmailThreadSummary, {
          tenantId: parsed.tenantId,
          organizationId: parsed.organizationId,
          entityId: parsed.entityId,
          threadKey: parsed.threadKey,
          messageSetDigest: parsed.messageSetDigest,
          locale: parsed.locale,
          summary: parsed.summary,
          sentiment: parsed.sentiment,
          messageCount: parsed.messageCount,
        })
        transactionalEm.persist(created)
        await transactionalEm.flush()
        return created.id
      })
      if (!id) return { id: null, inserted: false, reason: 'stale' }
      return { id, inserted: true }
    } catch (error) {
      const code = readErrorCode(error)
      if (code === POSTGRES_UNIQUE_VIOLATION) return { id: null, inserted: false }
      if (code && CONTENTION_CODES.has(code)) return { id: null, inserted: false, reason: 'stale' }
      const failure = new Error('[internal] email_thread_summary_insert_failed')
      Object.assign(failure, { code: code ?? 'unknown' })
      throw failure
    }
  },

  buildLog: async ({ input, result }) => {
    if (!result.inserted || !result.id) return { skipLog: true }
    const parsed = emailThreadSummaryCreateCommandSchema.parse(input)
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('customers.emailSummary.log.created', 'Generated an AI email thread summary'),
      resourceKind: EMAIL_THREAD_SUMMARY_RESOURCE_KIND,
      resourceId: result.id,
      tenantId: parsed.tenantId,
      organizationId: parsed.organizationId,
      replayable: false,
      snapshotAfter: {
        id: result.id,
        entityId: parsed.entityId,
        threadKey: parsed.threadKey,
        messageCount: parsed.messageCount,
      },
    }
  },
}

registerCommand(createEmailThreadSummaryCommand)

export { createEmailThreadSummaryCommand }
