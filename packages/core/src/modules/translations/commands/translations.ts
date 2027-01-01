import { translationEditorVersion } from '../lib/editor-version'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import type {
  CommandHandler,
  CommandReplayAuthorizationArgs,
  CommandReplayOperation,
  CommandRuntimeContext,
  CommandUndoLogEntry,
} from '@open-mercato/shared/lib/commands'
import { ensureOrganizationScope, ensureTenantScope } from '@open-mercato/shared/lib/commands/scope'
import { extractUndoPayload } from '@open-mercato/shared/lib/commands/undo'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { CrudHttpError, isUniqueViolation } from '@open-mercato/shared/lib/crud/errors'
import { type Generated, type Kysely, sql } from 'kysely'
import type { EntityManager } from '@mikro-orm/postgresql'
import { isDeepStrictEqual } from 'node:util'
import { invalidateTranslationOverlayCache } from '@open-mercato/shared/lib/crud/cache'
import {
  dispatchTranslationReindexIntent,
  recordTranslationReindexIntent,
  type TranslationReindexIntentRecord,
  type TranslationReindexOutboxTable,
} from '../lib/reindex-outbox'
import { assertTranslationTargetAccess } from '../lib/target-access'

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
  entity_translation_reindex_outbox: TranslationReindexOutboxTable
}

type TranslationRow = {
  id: string
  entity_type: string
  entity_id: string
  translations: TranslationSnapshot['translations']
  organization_id: string | null
  tenant_id: string | null
}

type EditorInput = { editorVersion?: string; editableFields?: string[] }

type SaveInput = EditorInput & {
  entityType: string
  entityId: string
  translations: Record<string, Record<string, string | null>>
  organizationId: string | null
  tenantId: string
}

type DeleteInput = EditorInput & {
  entityType: string
  entityId: string
  organizationId: string | null
  tenantId: string
}

async function editorConflict(): Promise<never> {
  const { translate } = await resolveTranslations()
  throw new CrudHttpError(409, { code: 'translation_editor_conflict', error: translate(
    'translations.manager.errors.concurrentEdit', 'These translations changed. Reload the editor before saving.',
  ) })
}

function hiddenFields(
  stored: TranslationsDatabase['entity_translations']['translations'],
  editable: readonly string[],
): Record<string, Record<string, unknown>> {
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return {}
  const allowed = new Set(editable)
  return Object.fromEntries(Object.entries(stored).flatMap(([locale, fields]) => {
    if (!fields || typeof fields !== 'object' || Array.isArray(fields)) return []
    const hidden = Object.entries(fields).filter(([key, value]) =>
      !allowed.has(key) || (typeof value !== 'string' && value !== null),
    )
    return hidden.length ? [[locale, Object.fromEntries(hidden)]] : []
  }))
}

function resolveDb(ctx: CommandRuntimeContext): Kysely<TranslationsDatabase> {
  const em = ctx.container.resolve('em') as EntityManager
  return em.getKysely<TranslationsDatabase>()
}

function asPlainRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

function readOptionalNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function extractTranslationRedoInput(
  operation: CommandReplayOperation,
  input: unknown,
  logEntry: CommandUndoLogEntry,
): Record<string, unknown> | null {
  if (operation !== 'redo') return null
  const direct = asPlainRecord(input)
  if (direct && !('undo' in direct)) return direct
  const payload = asPlainRecord(logEntry.commandPayload)
  if (payload && '__redoInput' in payload) {
    return asPlainRecord(payload.__redoInput)
  }
  return null
}

function resolveConsistentTranslationString(values: Array<string | null | undefined>): { ok: boolean; value: string | null } {
  let resolved: string | null = null
  for (const raw of values) {
    const value = readOptionalNonEmptyString(raw)
    if (!value) continue
    if (resolved !== null && resolved !== value) return { ok: false, value: null }
    resolved = value
  }
  return { ok: true, value: resolved }
}

function resolveConsistentTranslationOrgId(values: Array<string | null | undefined>): { ok: boolean; value: string | null } {
  let seen = false
  let resolved: string | null = null
  for (const raw of values) {
    if (raw === undefined) continue
    const value = raw === null ? null : readOptionalNonEmptyString(raw)
    if (!seen) {
      seen = true
      resolved = value
    } else if (resolved !== value) {
      return { ok: false, value: null }
    }
  }
  return { ok: true, value: resolved }
}

function resolveTranslationReplayEm(ctx: CommandRuntimeContext, explicitEm?: unknown): EntityManager | null {
  if (explicitEm && typeof (explicitEm as Partial<EntityManager>).findOne === 'function') {
    return explicitEm as EntityManager
  }
  if (ctx.transactionalEm) return ctx.transactionalEm
  try {
    const resolved = ctx.container.resolve('em') as EntityManager | undefined
    return resolved ?? null
  } catch {
    return null
  }
}

async function authorizeTranslationReplay(params: {
  operation: CommandReplayOperation
  input?: unknown
  ctx: CommandRuntimeContext
  logEntry: CommandUndoLogEntry
  em?: unknown
}): Promise<void> {
  const { operation, input, ctx, logEntry, em: explicitEm } = params
  if (ctx.systemActor === true && !ctx.auth) return
  if (!ctx.auth?.sub) {
    throw new CrudHttpError(403, { error: 'Forbidden' })
  }

  const undoPayload = extractUndoPayload<TranslationUndoPayload>(logEntry)
  const before = undoPayload?.before ?? (asPlainRecord(logEntry.snapshotBefore) as TranslationSnapshot | null)
  const after = undoPayload?.after ?? (asPlainRecord(logEntry.snapshotAfter) as TranslationSnapshot | null)
  const redoInput = extractTranslationRedoInput(operation, input, logEntry)

  const entityTypeRes = resolveConsistentTranslationString([
    readOptionalNonEmptyString(redoInput?.entityType),
    before?.entityType,
    after?.entityType,
  ])
  const tenantIdRes = resolveConsistentTranslationString([
    readOptionalNonEmptyString(redoInput?.tenantId),
    before?.tenantId,
    after?.tenantId,
    logEntry.tenantId,
  ])
  const orgIdRes = resolveConsistentTranslationOrgId([
    redoInput && 'organizationId' in redoInput ? (redoInput.organizationId as string | null | undefined) : undefined,
    before ? before.organizationId : undefined,
    after ? after.organizationId : undefined,
    logEntry.organizationId,
  ])
  if (!entityTypeRes.ok || !entityTypeRes.value || !tenantIdRes.ok || !tenantIdRes.value || !orgIdRes.ok) {
    throw new CrudHttpError(403, { error: 'Forbidden' })
  }

  ensureTenantScope(ctx, tenantIdRes.value)
  if (orgIdRes.value !== null) {
    ensureOrganizationScope(ctx, orgIdRes.value)
  }

  const em = resolveTranslationReplayEm(ctx, explicitEm)
  if (!em) {
    throw new CrudHttpError(403, { error: 'Forbidden' })
  }

  await assertTranslationTargetAccess({
    container: ctx.container,
    em,
    auth: ctx.auth,
    entityType: entityTypeRes.value,
    tenantId: tenantIdRes.value,
    organizationId: orgIdRes.value,
    action: 'manage',
  })
}

const authorizeTranslationCommandReplay = async (
  args: CommandReplayAuthorizationArgs<SaveInput | DeleteInput>,
): Promise<void> => {
  await authorizeTranslationReplay({
    operation: args.operation,
    input: args.input,
    ctx: args.ctx,
    logEntry: args.logEntry,
  })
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

async function dropTranslatedListCache(
  ctx: CommandRuntimeContext,
  entityType: string | null | undefined,
  tenantId: string | null | undefined,
): Promise<void> {
  if (!entityType) return
  await invalidateTranslationOverlayCache(ctx.container, entityType, tenantId ?? null).catch(() => undefined)
}

async function assertEditorPrecondition(
  input: EditorInput,
  current: (TranslationRow & { updated_at: Date }) | undefined,
  replay?: TranslationUndoPayload,
): Promise<void> {
  if (input.editorVersion === undefined) return
  if (replay) {
    // Undo restores the row's original identity, scope and values with a new
    // updated_at. Compare the snapshot under the same lock used for the write.
    if (!isDeepStrictEqual(current ? toTranslationSnapshot(current) : null, replay.before)) {
      await editorConflict()
    }
  } else if (input.editorVersion !== translationEditorVersion(current)) {
    await editorConflict()
  }
}

async function saveTranslation(input: SaveInput, ctx: CommandRuntimeContext, replay?: TranslationUndoPayload) {
  const db = resolveDb(ctx)

  const { before, snapshot, intent } = await db.transaction().execute(async (trx) => {
    const existing = await trx
      .selectFrom('entity_translations')
      .selectAll()
      .where('entity_type', '=', input.entityType)
      .where('entity_id', '=', input.entityId)
      .where(sql<boolean>`tenant_id is not distinct from ${input.tenantId}`)
      .where(sql<boolean>`organization_id is not distinct from ${input.organizationId}`)
      .forUpdate()
      .executeTakeFirst()

    await assertEditorPrecondition(input, existing, replay)
    const translations: Record<string, Record<string, unknown>> = { ...input.translations }
    if (existing && input.editableFields) {
      for (const [locale, hidden] of Object.entries(hiddenFields(existing.translations, input.editableFields))) {
        translations[locale] = { ...hidden, ...translations[locale] }
      }
    }
    const before = existing ? toTranslationSnapshot(existing) : null
    if (existing) {
      await trx
        .updateTable('entity_translations')
        .set({
          translations: sql`${JSON.stringify(translations)}::jsonb`,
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
          translations: sql`${JSON.stringify(translations)}::jsonb`,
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

    const intent = await recordTranslationReindexIntent(trx, {
      entityType: input.entityType,
      entityId: input.entityId,
      organizationId: input.organizationId,
      tenantId: input.tenantId,
      eventId: 'translations.translation.updated',
    })

    return { before, snapshot: saved ? toTranslationSnapshot(saved) : null, intent }
  }).catch(async (error: unknown) => {
    if (input.editorVersion === 'absent' && isUniqueViolation(error, 'entity_translations_scope_uq')) {
      return editorConflict()
    }
    throw error
  })

  // Dispatch AFTER the write + outbox intent commit — never announce a change that rolled back.
  await dispatchTranslationReindexIntent(db, intent)
  await dropTranslatedListCache(ctx, input.entityType, input.tenantId)

  return { rowId: snapshot?.id ?? '', before, snapshot }
}

const saveTranslationCommand: CommandHandler<SaveInput, { rowId: string; before: TranslationSnapshot | null; snapshot: TranslationSnapshot | null }> = {
  id: 'translations.translation.save',
  replayAuthorization: {
    features: ['translations.manage'],
  },
  authorizeReplay: authorizeTranslationCommandReplay,

  async prepare(input, ctx) {
    ensureTenantScope(ctx, input.tenantId)
    if (input.organizationId !== null) {
      ensureOrganizationScope(ctx, input.organizationId)
    } else if (ctx.auth?.isSuperAdmin !== true && Array.isArray(ctx.organizationScope?.allowedIds)) {
      throw new CrudHttpError(403, { error: 'Forbidden' })
    }
    return {}
  },

  execute: saveTranslation,

  redo({ input, ctx, logEntry }) {
    return saveTranslation(input, ctx, extractUndoPayload<TranslationUndoPayload>(logEntry) ?? {})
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

    const intent = await db.transaction().execute(async (trx) => {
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
        return recordTranslationReindexIntent(trx, {
          entityType: after.entityType,
          entityId: after.entityId,
          organizationId: after.organizationId,
          tenantId: after.tenantId,
          eventId: 'translations.translation.deleted',
        })
      }

      await trx
        .updateTable('entity_translations')
        .set({
          translations: sql`${JSON.stringify(before.translations)}::jsonb`,
          updated_at: sql`now()`,
        })
        .where('id', '=', current.id)
        .execute()

      return recordTranslationReindexIntent(trx, {
        entityType: after.entityType,
        entityId: after.entityId,
        organizationId: after.organizationId,
        tenantId: after.tenantId,
        eventId: 'translations.translation.updated',
      })
    })
    await dispatchTranslationReindexIntent(db, intent)
    await dropTranslatedListCache(ctx, after.entityType, after.tenantId)
  },
}

async function deleteTranslation(input: DeleteInput, ctx: CommandRuntimeContext, replay?: TranslationUndoPayload) {
  const db = resolveDb(ctx)
  const { deleted, intent } = await db.transaction().execute(async (trx) => {
    const scoped = trx.selectFrom('entity_translations').selectAll()
      .where('entity_type', '=', input.entityType)
      .where('entity_id', '=', input.entityId)
      .where(sql<boolean>`tenant_id is not distinct from ${input.tenantId}`)
      .where(sql<boolean>`organization_id is not distinct from ${input.organizationId}`)
    const row = await scoped.forUpdate().executeTakeFirst()
    await assertEditorPrecondition(input, row, replay)
    if (!row) return { deleted: undefined, intent: null }
    if (input.editableFields && Object.keys(hiddenFields(row.translations, input.editableFields)).length) {
      await editorConflict()
    }
    const removed = await trx.deleteFrom('entity_translations').where('id', '=', row.id).returningAll().executeTakeFirst()
    const intent = removed
      ? await recordTranslationReindexIntent(trx, {
          entityType: input.entityType,
          entityId: input.entityId,
          organizationId: input.organizationId,
          tenantId: input.tenantId,
          eventId: 'translations.translation.deleted',
        })
      : null
    return { deleted: removed, intent }
  })

  if (intent) {
    await dispatchTranslationReindexIntent(db, intent)
  }
  await dropTranslatedListCache(ctx, input.entityType, input.tenantId)

  return { deleted: Boolean(deleted), before: deleted ? toTranslationSnapshot(deleted) : null }
}

const deleteTranslationCommand: CommandHandler<DeleteInput, { deleted: boolean; before: TranslationSnapshot | null }> = {
  id: 'translations.translation.delete',
  replayAuthorization: {
    features: ['translations.manage'],
  },
  authorizeReplay: authorizeTranslationCommandReplay,

  async prepare(input, ctx) {
    ensureTenantScope(ctx, input.tenantId)
    if (input.organizationId !== null) {
      ensureOrganizationScope(ctx, input.organizationId)
    } else if (ctx.auth?.isSuperAdmin !== true && Array.isArray(ctx.organizationScope?.allowedIds)) {
      throw new CrudHttpError(403, { error: 'Forbidden' })
    }
    return {}
  },

  execute: deleteTranslation,

  redo({ input, ctx, logEntry }) {
    return deleteTranslation(input, ctx, extractUndoPayload<TranslationUndoPayload>(logEntry) ?? {})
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
    const db = resolveDb(ctx)
    const intent = await restoreDeletedTranslation(before, db)
    if (intent) {
      await dispatchTranslationReindexIntent(db, intent)
      await dropTranslatedListCache(ctx, before.entityType, before.tenantId)
    }
  },
}

async function restoreDeletedTranslation(
  before: TranslationSnapshot,
  db: Kysely<TranslationsDatabase>,
): Promise<TranslationReindexIntentRecord | null> {
  try {
    return await db.transaction().execute(async (trx) => {
      const existing = await trx
        .selectFrom('entity_translations')
        .select(['id', 'translations'])
        .where('entity_type', '=', before.entityType)
        .where('entity_id', '=', before.entityId)
        .where(sql<boolean>`tenant_id is not distinct from ${before.tenantId}`)
        .where(sql<boolean>`organization_id is not distinct from ${before.organizationId}`)
        .executeTakeFirst()

      if (existing) {
        if (sameTranslations(existing.translations, before.translations)) return null
        return throwTranslationUndoConflict()
      }

      await trx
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

      return recordTranslationReindexIntent(trx, {
        entityType: before.entityType,
        entityId: before.entityId,
        organizationId: before.organizationId,
        tenantId: before.tenantId,
        eventId: 'translations.translation.updated',
      })
    })
  } catch (err) {
    if (isUniqueViolation(err, 'entity_translations_scope_uq') || isUniqueViolation(err, 'entity_translations_pkey')) {
      return throwTranslationUndoConflict()
    }
    throw err
  }
}

registerCommand(saveTranslationCommand)
registerCommand(deleteTranslationCommand)
