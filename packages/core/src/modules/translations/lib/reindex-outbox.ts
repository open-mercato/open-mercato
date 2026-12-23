import { randomUUID } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import { type Generated, type Kysely, type Transaction, sql } from 'kysely'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { emitTranslationsEvent } from '../events'

const logger = createLogger('translations').child({ component: 'reindex-outbox' })

export const TRANSLATIONS_REINDEX_OUTBOX_QUEUE = 'translations-reindex-outbox'

const OUTBOX_LEASE_MS = 30_000
const OUTBOX_BASE_BACKOFF_SECONDS = 5
const OUTBOX_MAX_BACKOFF_SECONDS = 300
const OUTBOX_MAX_ATTEMPTS = 20
const OUTBOX_MAX_ERROR_LENGTH = 2_000

export type TranslationReindexEventId =
  | 'translations.translation.updated'
  | 'translations.translation.deleted'

export type TranslationReindexOutboxTable = {
  id: Generated<string>
  entity_type: string
  entity_id: string
  organization_id: string | null
  tenant_id: string | null
  event_id: TranslationReindexEventId
  dispatch_token: string
  attempts: number
  last_error: string | null
  next_attempt_at: Date
  created_at: Generated<Date>
  updated_at: Generated<Date>
}

export type TranslationReindexOutboxDatabase = {
  entity_translation_reindex_outbox: TranslationReindexOutboxTable
}

export type TranslationReindexIntentInput = {
  entityType: string
  entityId: string
  organizationId: string | null
  tenantId: string | null
  eventId: TranslationReindexEventId
}

export type TranslationReindexIntentRecord = TranslationReindexIntentInput & {
  id: string
  dispatchToken: string
  attempts: number
  updatedAt: Date | string
}

export type ReconcileTranslationReindexOutboxResult = {
  processed: number
  succeeded: number
  failed: number
}

export function computeReindexOutboxBackoffSeconds(attempts: number): number {
  const safeAttempts = Math.max(0, Math.min(10, Math.floor(attempts)))
  return Math.min(OUTBOX_MAX_BACKOFF_SECONDS, OUTBOX_BASE_BACKOFF_SECONDS * (2 ** safeAttempts))
}

function formatOutboxError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return message.slice(0, OUTBOX_MAX_ERROR_LENGTH)
}

export async function recordTranslationReindexIntent<DB extends TranslationReindexOutboxDatabase>(
  trx: Kysely<DB> | Transaction<DB>,
  input: TranslationReindexIntentInput,
): Promise<TranslationReindexIntentRecord> {
  const db = trx as unknown as Kysely<TranslationReindexOutboxDatabase>
  const dispatchToken = randomUUID()
  const initialLeaseUntil = new Date(Date.now() + OUTBOX_LEASE_MS)
  const row = await db
    .insertInto('entity_translation_reindex_outbox')
    .values({
      entity_type: input.entityType,
      entity_id: input.entityId,
      organization_id: input.organizationId,
      tenant_id: input.tenantId,
      event_id: input.eventId,
      dispatch_token: dispatchToken,
      attempts: 0,
      last_error: null,
      next_attempt_at: initialLeaseUntil,
      created_at: sql`clock_timestamp()`,
      updated_at: sql`clock_timestamp()`,
    })
    .onConflict((oc) =>
      oc
        .expression(sql`
          "entity_type",
          "entity_id",
          coalesce("organization_id", '00000000-0000-0000-0000-000000000000'::uuid),
          coalesce("tenant_id", '00000000-0000-0000-0000-000000000000'::uuid)
        `)
        .doUpdateSet({
          event_id: input.eventId,
          dispatch_token: dispatchToken,
          attempts: 0,
          last_error: null,
          next_attempt_at: initialLeaseUntil,
          updated_at: sql`clock_timestamp()`,
        }),
    )
    .returning(['id', 'dispatch_token', 'updated_at'])
    .executeTakeFirstOrThrow()

  return {
    ...input,
    id: row.id,
    dispatchToken: row.dispatch_token,
    attempts: 0,
    updatedAt: row.updated_at,
  }
}

export async function dispatchTranslationReindexIntent<DB extends TranslationReindexOutboxDatabase>(
  db: Kysely<DB>,
  intent: TranslationReindexIntentRecord,
  options?: { now?: Date },
): Promise<boolean> {
  const outboxDb = db as unknown as Kysely<TranslationReindexOutboxDatabase>
  const payload = {
    entityType: intent.entityType,
    entityId: intent.entityId,
    organizationId: intent.organizationId,
    tenantId: intent.tenantId,
  }
  try {
    await emitTranslationsEvent(intent.eventId, payload, {
      persistent: true,
      tenantId: intent.tenantId ?? null,
      organizationId: intent.organizationId ?? null,
    })
  } catch (err: unknown) {
    const attributes = {
      eventId: intent.eventId,
      entityType: intent.entityType,
      entityId: intent.entityId,
      tenantId: intent.tenantId ?? undefined,
      organizationId: intent.organizationId ?? undefined,
    }
    logger.error('Failed to enqueue translation reindex event', { err, ...attributes })
    reportTelemetryError(err, {
      module: 'translations',
      code: 'translations.reindex_event_enqueue_failed',
      attributes,
    })

    const now = options?.now ?? new Date()
    const nextAttempts = intent.attempts + 1
    const backoffSeconds = computeReindexOutboxBackoffSeconds(intent.attempts)
    const nextAttemptAt = new Date(now.getTime() + backoffSeconds * 1000)

    if (nextAttempts >= OUTBOX_MAX_ATTEMPTS) {
      logger.error('Dead-lettered translation reindex outbox row after maximum attempts', {
        outboxId: intent.id,
        attempts: nextAttempts,
        ...attributes,
      })
      reportTelemetryError(err, {
        module: 'translations',
        code: 'translations.reindex_outbox_dead_lettered',
        attributes: {
          ...attributes,
          attempts: nextAttempts,
        },
      })
    }

    await outboxDb
      .updateTable('entity_translation_reindex_outbox')
      .set({
        attempts: nextAttempts,
        last_error: formatOutboxError(err),
        next_attempt_at: nextAttemptAt,
        dispatch_token: randomUUID(),
        updated_at: sql`clock_timestamp()`,
      })
      .where('id', '=', intent.id)
      .where('dispatch_token', '=', intent.dispatchToken)
      .execute()
      .catch((updateError: unknown) => {
        logger.warn('Failed to update translation reindex outbox backoff', {
          err: updateError,
          outboxId: intent.id,
          ...attributes,
        })
        reportTelemetryError(updateError, {
          module: 'translations',
          code: 'translations.reindex_outbox_backoff_update_failed',
          attributes: {
            ...attributes,
            outboxId: intent.id,
          },
        })
      })
    return false
  }

  await outboxDb
    .deleteFrom('entity_translation_reindex_outbox')
    .where('id', '=', intent.id)
    .where('dispatch_token', '=', intent.dispatchToken)
    .execute()
    .catch((deleteError: unknown) => {
      logger.warn('Failed to delete dispatched translation reindex outbox row', {
        err: deleteError,
        outboxId: intent.id,
        entityType: intent.entityType,
        entityId: intent.entityId,
      })
      reportTelemetryError(deleteError, {
        module: 'translations',
        code: 'translations.reindex_outbox_delete_failed',
        attributes: {
          outboxId: intent.id,
          entityType: intent.entityType,
          entityId: intent.entityId,
        },
      })
    })
  return true
}

export async function reconcileTranslationReindexOutbox(
  em: EntityManager,
  options?: { tenantId?: string | null; allowAllTenants?: boolean; limit?: number; now?: Date },
): Promise<ReconcileTranslationReindexOutboxResult> {
  if (options?.tenantId === undefined && options?.allowAllTenants !== true) {
    throw new Error('[internal] Translation reindex outbox reconciliation requires tenantId or explicit allowAllTenants')
  }
  const now = options?.now ?? new Date()
  const limit = Math.max(1, Math.min(500, Math.floor(options?.limit ?? 50)))
  const leaseUntil = new Date(now.getTime() + OUTBOX_LEASE_MS)
  const db = em.getKysely<TranslationReindexOutboxDatabase>()

  const claimed = await db.transaction().execute(async (trx) => {
    let query = trx
      .selectFrom('entity_translation_reindex_outbox')
      .select(['id'])
      .where('next_attempt_at', '<=', now)
      .where('attempts', '<', OUTBOX_MAX_ATTEMPTS)
      .orderBy('next_attempt_at', 'asc')
      .orderBy('attempts', 'asc')
      .orderBy('id', 'asc')
      .limit(limit)
      .forUpdate()
      .skipLocked()

    if (options?.tenantId !== undefined) {
      query = options.tenantId === null
        ? query.where('tenant_id', 'is', null)
        : query.where('tenant_id', '=', options.tenantId)
    }

    const dueRows = await query.execute()
    if (dueRows.length === 0) return []

    const ids = dueRows.map((row) => row.id)
    const claimToken = randomUUID()
    return trx
      .updateTable('entity_translation_reindex_outbox')
      .set({
        next_attempt_at: leaseUntil,
        dispatch_token: claimToken,
        updated_at: sql`clock_timestamp()`,
      })
      .where('id', 'in', ids)
      .returning([
        'id',
        'entity_type',
        'entity_id',
        'organization_id',
        'tenant_id',
        'event_id',
        'dispatch_token',
        'attempts',
        'updated_at',
      ])
      .execute()
  })

  let succeeded = 0
  let failed = 0
  for (const row of claimed) {
    const ok = await dispatchTranslationReindexIntent(
      db,
      {
        id: row.id,
        entityType: row.entity_type,
        entityId: row.entity_id,
        organizationId: row.organization_id ?? null,
        tenantId: row.tenant_id ?? null,
        eventId: row.event_id,
        dispatchToken: row.dispatch_token,
        attempts: row.attempts,
        updatedAt: row.updated_at,
      },
      { now },
    )
    if (ok) succeeded += 1
    else failed += 1
  }

  return {
    processed: claimed.length,
    succeeded,
    failed,
  }
}
