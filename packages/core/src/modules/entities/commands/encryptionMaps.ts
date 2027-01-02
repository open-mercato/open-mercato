import type { EntityManager } from '@mikro-orm/postgresql'
import { registerCommand, type CommandHandler, type CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { ensureOrganizationScope, ensureTenantScope } from '@open-mercato/shared/lib/commands/scope'
import { forbidden } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { ModuleEncryptionFieldRule } from '@open-mercato/shared/modules/encryption'
import { upsertCanonicalEncryptionMap, type UpsertedEncryptionMap } from '../lib/encryption-maps'
import {
  assertEncryptionSettingsEditable,
  assertHashFieldsAllowed,
  findStoredEncryptionMap,
} from '../lib/encryption-map-rules'

export const ENCRYPTION_MAP_UPSERT_COMMAND_ID = 'entities.encryption_maps.upsert'
export const ENCRYPTION_MAP_RESOURCE_KIND = 'entities.encryption_map'

export type UpsertEncryptionMapCommandInput = {
  entityId: string
  tenantId: string
  organizationId: string | null
  fields: ModuleEncryptionFieldRule[]
  isActive: boolean
  expectedUpdatedAt: Date | null
}

type EncryptionMapSnapshot = {
  entityId: string
  fields: Array<{ field: string; hashField: string | null }>
  isActive: boolean
}

function toSnapshot(
  entityId: string,
  fields: readonly ModuleEncryptionFieldRule[],
  isActive: boolean,
): EncryptionMapSnapshot {
  return { entityId, fields: fields.map(({ field, hashField }) => ({ field, hashField: hashField ?? null })), isActive }
}

function resolveEntityManager(ctx: CommandRuntimeContext): EntityManager {
  return ctx.transactionalEm ?? (ctx.container.resolve('em') as EntityManager)
}

function ensureMapScope(input: UpsertEncryptionMapCommandInput, ctx: CommandRuntimeContext): void {
  ensureTenantScope(ctx, input.tenantId)
  if (input.organizationId) ensureOrganizationScope(ctx, input.organizationId)
  else if (ctx.organizationScope && ctx.organizationScope.allowedIds !== null) throw forbidden()
}

/**
 * Saves the encryption settings an administrator chose for one entity. The map and its action log row
 * commit together. It is not undoable: a replay needs only the undo permission, and it would restore
 * older settings without the checks a save goes through.
 */
const upsertEncryptionMapCommand: CommandHandler<UpsertEncryptionMapCommandInput, UpsertedEncryptionMap> = {
  id: ENCRYPTION_MAP_UPSERT_COMMAND_ID,
  isUndoable: false,
  atomicWrite: true,
  async prepare(input, ctx) {
    ensureMapScope(input, ctx)
    const stored = await findStoredEncryptionMap(resolveEntityManager(ctx), input)
    return stored ? { before: toSnapshot(stored.entityId, stored.fieldsJson, stored.isActive) } : null
  },
  async execute(input, ctx) {
    ensureMapScope(input, ctx)
    await assertEncryptionSettingsEditable(input.entityId)
    const em = resolveEntityManager(ctx)
    await assertHashFieldsAllowed(em, input)
    return upsertCanonicalEncryptionMap(em, {
      entityId: input.entityId,
      tenantId: input.tenantId,
      organizationId: input.organizationId,
      fields: input.fields,
      isActive: input.isActive,
      expectedUpdatedAt: input.expectedUpdatedAt,
    })
  },
  captureAfter: (input) => toSnapshot(input.entityId, input.fields, input.isActive),
  async buildLog({ input, result, snapshots }) {
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('entities.audit.encryptionMap.upsert', 'Update encryption settings'),
      resourceKind: ENCRYPTION_MAP_RESOURCE_KIND,
      resourceId: result.id,
      tenantId: input.tenantId,
      organizationId: input.organizationId,
      snapshotBefore: snapshots.before ?? null,
      snapshotAfter: snapshots.after ?? null,
      context: { entityId: input.entityId },
      replayable: false,
    }
  },
}

registerCommand(upsertEncryptionMapCommand)
