import { registerCommand } from '@open-mercato/shared/lib/commands'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { ensureTenantScope } from '@open-mercato/shared/lib/commands/scope'
import { extractUndoPayload } from '@open-mercato/shared/lib/commands/undo'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { CrudHttpError, isUniqueViolation } from '@open-mercato/shared/lib/crud/errors'
import { type Generated, type Kysely, sql } from 'kysely'
import type { EntityManager } from '@mikro-orm/postgresql'
import { isDeepStrictEqual } from 'node:util'
import { emitTranslationsEvent } from '../events'
import { invalidateTranslationOverlayCache } from '@open-mercato/shared/lib/crud/cache'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'

const logger = createLogger('translations').child({ component: 'commands/translations' })

type TranslationSnapshot = {
  id: string | null
  entityType: string
  entityId: string
  translations: Record<string, Record<string, string | null>> | null
  organizationId: string | null
  tenantId: string | null
}

type TranslationUndoPayload = {
  before?: TranslationSnapshot | null
  after?: TranslationSnapshot | null
}

type TranslationsDatabase = {
  entity_translations: {
    id: Generated<string>
    entity_type: string
    entity_id: string
    translations: Record<string, Record<string, string | null>>
    organization_id: string | null
    tenant_id: string | null
    created_at: Generated<Date>
    updated_at: Generated<Date>
  }
}

type TranslationRow = {
  id: string
  entity_type: string
  entity_id: string
  translations: TranslationSnapshot['translations']
  organization_id: string | null
  tenant_id: string | null
}

type SaveInput = {
  entityType: string
  entityId: string
  translations: Record<string, Record<string, string | null>>
  organizationId: string | null
  tenantId: string
}

type DeleteInput = {
  entityType: string
  entityId: string
  organizationId: string | null
  tenantId: string
}

function resolveDb(ctx: CommandRuntimeContext): Kysely<TranslationsDatabase> {
  const em = ctx.container.resolve('em') as EntityManager
  return em.getKysely<TranslationsDatabase>()
}

function toTranslationSnapshot(row: TranslationRow): TranslationSnapshot {
  return {
    id: row.id,
    entityType: row.entity_type,
    entityId: row.entity_id,
    translations: row.translations ?? null,
    organizationId: row.organization_id ?? null,
    tenantId: row.tenant_id,
  }
}

async function throwTranslationUndoConflict(): Promise<never> {
  const { translate } = await resolveTranslations()
  throw new CrudHttpError(409, {
    error: translate(
      'translations.errors.undoConflict',
      'These translations changed after the action you are undoing. Undo was refused.',
    ),
    code: 'translations.errors.undoConflict',
  })
}

function sameTranslations(
  current: TranslationSnapshot['translations'] | undefined,
  expected: TranslationSnapshot['translations'] | undefined,
): boolean {
  return isDeepStrictEqual(current ?? null, expected ?? null)
}

async function emitTranslationChange(
  eventId: 'translations.translation.updated' | 'translations.translation.deleted',
  snapshot: Pick<TranslationSnapshot, 'entityType' | 'entityId' | 'organizationId' | 'tenantId'>,
): Promise<void> {
  await emitTranslationsEvent(eventId, {
    entityType: snapshot.entityType,
    entityId: snapshot.entityId,
    organizationId: snapshot.organizationId,
    tenantId: snapshot.tenantId,
  }, { persistent: true }).catch((err: unknown) => {
    const attributes = {
      eventId,
      entityType: snapshot.entityType,
      entityId: snapshot.entityId,
      tenantId: snapshot.tenantId ?? undefined,
      organizationId: snapshot.organizationId ?? undefined,
    }
    logger.error('Failed to enqueue translation reindex event', { err, ...attributes })
    getTelemetryRuntime()?.reportError(err, {
      module: 'translations',
      code: 'translations.reindex_event_enqueue_failed',
      attributes,
    })
  })
}

async function dropTranslatedListCache(
  ctx: CommandRuntimeContext,
  entityType: string | null | undefined,
  tenantId: string | null | undefined,
): Promise<void> {
  if (!entityType) return
  await invalidateTranslationOverlayCache(ctx.container, entityType, tenantId ?? null).catch(() => undefined)
}

const saveTranslationCommand: CommandHandler<SaveInput, { rowId: string; before: TranslationSnapshot | null; snapshot: TranslationSnapshot | null }> = {
  id: 'translations.translation.save',

  async prepare(input, ctx) {
    ensureTenantScope(ctx, input.tenantId)
    return {}
  },

  async execute(input, ctx) {
    const db = resolveDb(ctx)

    const { before, snapshot } = await db.transaction().execute(async (trx) => {
      const existing = await trx
        .selectFrom('entity_translations')
        .selectAll()
        .where('entity_type', '=', input.entityType)
        .where('entity_id', '=', input.entityId)
        .where(sql<boolean>`tenant_id is not distinct from ${input.tenantId}`)
        .where(sql<boolean>`organization_id is not distinct from ${input.organizationId}`)
        .forUpdate()
        .executeTakeFirst()

      const before = existing ? toTranslationSnapshot(existing) : null
      if (existing) {
        await trx
          .updateTable('entity_translations')
          .set({
            translations: sql`${JSON.stringify(input.translations)}::jsonb`,
            updated_at: sql`now()`,
          })
          .where('id', '=', existing.id)
          .execute()
      } else {
        await trx
          .insertInto('entity_translations')
          .values({
            entity_type: input.entityType,
            entity_id: input.entityId,
            organization_id: input.organizationId,
            tenant_id: input.tenantId,
            translations: sql`${JSON.stringify(input.translations)}::jsonb`,
            created_at: sql`now()`,
            updated_at: sql`now()`,
          })
          .execute()
      }

      const saved = await trx
        .selectFrom('entity_translations')
        .selectAll()
        .where('entity_type', '=', input.entityType)
        .where('entity_id', '=', input.entityId)
        .where(sql<boolean>`tenant_id is not distinct from ${input.tenantId}`)
        .where(sql<boolean>`organization_id is not distinct from ${input.organizationId}`)
        .executeTakeFirst()

      return { before, snapshot: saved ? toTranslationSnapshot(saved) : null }
    })

    // Emit AFTER the write commits — never announce a change that rolled back.
    await emitTranslationChange('translations.translation.updated', input)
    await dropTranslatedListCache(ctx, input.entityType, input.tenantId)

    return { rowId: snapshot?.id ?? '', before, snapshot }
  },

  async captureAfter(_input, result) {
    return result.snapshot
  },

  async buildLog({ snapshots, result }) {
    const { translate } = await resolveTranslations()
    const before = result.before
    const after = snapshots.after as TranslationSnapshot | null | undefined
    return {
      actionLabel: translate('translations.audit.save', 'Save translation'),
      resourceKind: 'translations.translation',
      resourceId: result.rowId,
      tenantId: after?.tenantId ?? before?.tenantId ?? null,
      organizationId: after?.organizationId ?? before?.organizationId ?? null,
      snapshotBefore: before ?? null,
      snapshotAfter: after ?? null,
      payload: {
        undo: { before: before ?? null, after: after ?? null } satisfies TranslationUndoPayload,
      },
    }
  },

  async undo({ logEntry, ctx }) {
    const payload = extractUndoPayload<TranslationUndoPayload>(logEntry)
    const before = payload?.before ?? null
    const after = payload?.after ?? null
    if (!after) return throwTranslationUndoConflict()
    const db = resolveDb(ctx)

    try {
      const restored = await db.transaction().execute(async (trx) => {
        const current = await trx
          .selectFrom('entity_translations')
          .selectAll()
          .where('entity_type', '=', after.entityType)
          .where('entity_id', '=', after.entityId)
          .where(sql<boolean>`tenant_id is not distinct from ${after.tenantId}`)
          .where(sql<boolean>`organization_id is not distinct from ${after.organizationId}`)
          .forUpdate()
          .executeTakeFirst()

        if (!current || current.id !== after.id || !sameTranslations(current.translations, after.translations)) {
          return throwTranslationUndoConflict()
        }

        if (!before || !before.translations) {
          await trx.deleteFrom('entity_translations').where('id', '=', current.id).execute()
          return 'removed' as const
        }

        await trx
          .updateTable('entity_translations')
          .set({
            translations: sql`${JSON.stringify(before.translations)}::jsonb`,
            updated_at: sql`now()`,
          })
          .where('id', '=', current.id)
          .execute()
        return 'restored' as const
      })
      await emitTranslationChange(
        restored === 'removed' ? 'translations.translation.deleted' : 'translations.translation.updated',
        after,
      )
    } finally {
      await dropTranslatedListCache(ctx, after.entityType, after.tenantId)
    }
  },
}

const deleteTranslationCommand: CommandHandler<DeleteInput, { deleted: boolean; before: TranslationSnapshot | null }> = {
  id: 'translations.translation.delete',

  async prepare(input, ctx) {
    ensureTenantScope(ctx, input.tenantId)
    return {}
  },

  async execute(input, ctx) {
    const db = resolveDb(ctx)
    const deleted = await db
      .deleteFrom('entity_translations')
      .where('entity_type', '=', input.entityType)
      .where('entity_id', '=', input.entityId)
      .where(sql<boolean>`tenant_id is not distinct from ${input.tenantId}`)
      .where(sql<boolean>`organization_id is not distinct from ${input.organizationId}`)
      .returningAll()
      .executeTakeFirst()

    await emitTranslationChange('translations.translation.deleted', input)
    await dropTranslatedListCache(ctx, input.entityType, input.tenantId)

    return { deleted: Boolean(deleted), before: deleted ? toTranslationSnapshot(deleted) : null }
  },

  async buildLog({ result }) {
    const before = result.before
    if (!before) return null
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('translations.audit.delete', 'Delete translation'),
      resourceKind: 'translations.translation',
      resourceId: before.id ?? undefined,
      tenantId: before.tenantId,
      organizationId: before.organizationId,
      snapshotBefore: before,
      payload: {
        undo: { before } satisfies TranslationUndoPayload,
      },
    }
  },

  async undo({ logEntry, ctx }) {
    const payload = extractUndoPayload<TranslationUndoPayload>(logEntry)
    const before = payload?.before
    if (!before || !before.translations) return
    try {
      const inserted = await restoreDeletedTranslation(before, ctx)
      if (inserted) await emitTranslationChange('translations.translation.updated', before)
    } finally {
      await dropTranslatedListCache(ctx, before.entityType, before.tenantId)
    }
  },
}

async function restoreDeletedTranslation(before: TranslationSnapshot, ctx: CommandRuntimeContext): Promise<boolean> {
    const db = resolveDb(ctx)

    const existing = await db
      .selectFrom('entity_translations')
      .select(['id', 'translations'])
      .where('entity_type', '=', before.entityType)
      .where('entity_id', '=', before.entityId)
      .where(sql<boolean>`tenant_id is not distinct from ${before.tenantId}`)
      .where(sql<boolean>`organization_id is not distinct from ${before.organizationId}`)
      .executeTakeFirst()

    if (existing) {
      if (sameTranslations(existing.translations, before.translations)) return false
      return throwTranslationUndoConflict()
    }

    try {
      await db
        .insertInto('entity_translations')
        .values({
          ...(before.id ? { id: before.id } : {}),
          entity_type: before.entityType,
          entity_id: before.entityId,
          organization_id: before.organizationId,
          tenant_id: before.tenantId,
          translations: sql`${JSON.stringify(before.translations)}::jsonb`,
          created_at: sql`now()`,
          updated_at: sql`now()`,
        })
        .execute()
      return true
    } catch (err) {
      if (isUniqueViolation(err, 'entity_translations_scope_uq') || isUniqueViolation(err, 'entity_translations_pkey')) {
        return throwTranslationUndoConflict()
      }
      throw err
    }
}

registerCommand(saveTranslationCommand)
registerCommand(deleteTranslationCommand)
