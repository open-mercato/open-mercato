import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { extractUndoPayload } from '@open-mercato/shared/lib/commands/undo'
import { requireTenantWideWriteAccess } from '@open-mercato/shared/lib/auth/tenantWideWriteAccess'
import { badRequest, CrudHttpError, notFound } from '@open-mercato/shared/lib/crud/errors'
import { withUniqueViolationAs } from '../lib/uniqueConflicts'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { Dictionary } from '@open-mercato/core/modules/dictionaries/data/entities'
import {
  AccessScopeDimension,
  AccessScopeGrant,
  type AccessScopeCustomDimensionValueSource,
} from '../data/entities'
import {
  accessScopeDimensionCreateSchema,
  accessScopeDimensionUpdateSchema,
  type AccessScopeDimensionCreateInput,
  type AccessScopeDimensionUpdateInput,
} from '../data/validators'
import { findCustomDimension } from '../services/dimensionCatalog'
import { invalidateGrantCaches } from '../services/grantAdministration'

export const ACCESS_SCOPE_DIMENSION_RESOURCE_KIND = 'access_scopes.dimension'

export type AccessScopeDimensionSnapshot = {
  id: string
  tenantId: string
  code: string
  label: string
  valueSource: AccessScopeCustomDimensionValueSource
  dictionaryId: string | null
  multiValue: boolean
  updatedAt: string
}

type DimensionUndoPayload = {
  before?: AccessScopeDimensionSnapshot | null
  after?: AccessScopeDimensionSnapshot | null
}

type DimensionDeleteInput = { id: string }

export function snapshotDimension(dimension: AccessScopeDimension): AccessScopeDimensionSnapshot {
  return {
    id: dimension.id,
    tenantId: dimension.tenantId,
    code: dimension.code,
    label: dimension.label,
    valueSource: dimension.valueSource,
    dictionaryId: dimension.dictionaryId ?? null,
    multiValue: dimension.multiValue === true,
    updatedAt: dimension.updatedAt instanceof Date ? dimension.updatedAt.toISOString() : String(dimension.updatedAt),
  }
}

function applySnapshot(dimension: AccessScopeDimension, snapshot: AccessScopeDimensionSnapshot): void {
  dimension.label = snapshot.label
  dimension.valueSource = snapshot.valueSource
  dimension.dictionaryId = snapshot.dictionaryId
  dimension.multiValue = snapshot.multiValue
}

function forkEm(ctx: CommandRuntimeContext): EntityManager {
  return ctx.container.resolve<EntityManager>('em').fork()
}

async function requireTenantId(ctx: CommandRuntimeContext): Promise<string> {
  const tenantId = ctx.auth?.tenantId ?? null
  if (tenantId) return tenantId
  const { translate } = await resolveTranslations()
  throw badRequest(translate('access_scopes.errors.tenantRequired', 'Tenant context is required.'))
}

async function dimensionNotFound(): Promise<never> {
  const { translate } = await resolveTranslations()
  throw notFound(translate('access_scopes.errors.dimensionNotFound', 'Access scope dimension not found.'))
}

async function assertDictionaryInTenant(em: EntityManager, tenantId: string, dictionaryId: string | null): Promise<void> {
  if (!dictionaryId) return
  const dictionary = await findOneWithDecryption(
    em,
    Dictionary,
    { id: dictionaryId, tenantId, deletedAt: null } as FilterQuery<Dictionary>,
    {},
    { tenantId, organizationId: null },
  )
  if (dictionary) return
  const { translate } = await resolveTranslations()
  throw badRequest(translate('access_scopes.errors.dictionaryNotFound', 'The selected dictionary does not exist.'))
}

async function dimensionCodeTakenError(): Promise<CrudHttpError> {
  const { translate } = await resolveTranslations()
  return new CrudHttpError(409, {
    error: translate('access_scopes.errors.dimensionCodeTaken', 'A dimension with this code already exists.'),
    code: 'ACCESS_SCOPE_DIMENSION_CODE_TAKEN',
  })
}

async function assertCodeAvailable(em: EntityManager, tenantId: string, code: string): Promise<void> {
  if (!(await findCustomDimension(em, tenantId, { code }))) return
  throw await dimensionCodeTakenError()
}

export async function countGrantsUsingDimension(em: EntityManager, tenantId: string, code: string): Promise<number> {
  const grants = await findWithDecryption(
    em,
    AccessScopeGrant,
    { tenantId, deletedAt: null } as FilterQuery<AccessScopeGrant>,
    { fields: ['id', 'restrictions'] },
    { tenantId, organizationId: null },
  )
  return grants.filter((grant) => grant.restrictions && Object.prototype.hasOwnProperty.call(grant.restrictions, code)).length
}

async function assertDimensionUnused(em: EntityManager, tenantId: string, code: string): Promise<void> {
  const usage = await countGrantsUsingDimension(em, tenantId, code)
  if (usage === 0) return
  const { translate } = await resolveTranslations()
  throw new CrudHttpError(409, {
    error: translate('access_scopes.errors.dimensionInUse', 'This dimension is used by access scope grants. Remove it from those grants first.'),
    code: 'ACCESS_SCOPE_DIMENSION_IN_USE',
    grants: usage,
  })
}

async function invalidateTenant(ctx: CommandRuntimeContext, tenantId: string): Promise<void> {
  await invalidateGrantCaches(ctx.container, { tenantId, userId: null })
}

function buildDimensionLog(
  actionKey: string,
  fallback: string,
  before: AccessScopeDimensionSnapshot | null,
  after: AccessScopeDimensionSnapshot | null,
) {
  return async () => {
    const { translate } = await resolveTranslations()
    const subject = after ?? before
    return {
      actionLabel: translate(actionKey, fallback),
      resourceKind: ACCESS_SCOPE_DIMENSION_RESOURCE_KIND,
      resourceId: subject?.id ?? null,
      tenantId: subject?.tenantId ?? null,
      organizationId: null,
      snapshotBefore: before,
      snapshotAfter: after,
      payload: { undo: { before, after } satisfies DimensionUndoPayload },
    }
  }
}

async function loadSnapshotById(ctx: CommandRuntimeContext, id: string): Promise<AccessScopeDimensionSnapshot | null> {
  const tenantId = ctx.auth?.tenantId ?? null
  if (!tenantId) return null
  const dimension = await findCustomDimension(forkEm(ctx), tenantId, { id })
  return dimension ? snapshotDimension(dimension) : null
}

async function findAnyDimension(em: EntityManager, id: string, tenantId: string): Promise<AccessScopeDimension | null> {
  return findOneWithDecryption(
    em,
    AccessScopeDimension,
    { id, tenantId } as FilterQuery<AccessScopeDimension>,
    {},
    { tenantId, organizationId: null },
  )
}

const DIMENSIONS_MANAGE_FEATURES = ['access_scopes.dimensions.manage'] as const

async function assertDimensionsTenantWideAccess(ctx: CommandRuntimeContext, tenantId: string | null): Promise<void> {
  await requireTenantWideWriteAccess({
    container: ctx.container,
    userId: ctx.auth?.sub,
    tenantId,
    features: DIMENSIONS_MANAGE_FEATURES,
    systemActor: ctx.systemActor === true,
  })
}

const createDimensionCommand: CommandHandler<AccessScopeDimensionCreateInput, { id: string; updatedAt: string }> = {
  id: 'access_scopes.dimensions.create',
  replayAuthorization: { features: DIMENSIONS_MANAGE_FEATURES, tenantWide: true },
  async execute(rawInput, ctx) {
    const input = accessScopeDimensionCreateSchema.parse(rawInput)
    const tenantId = await requireTenantId(ctx)
    await assertDimensionsTenantWideAccess(ctx, tenantId)
    const em = forkEm(ctx)
    await assertCodeAvailable(em, tenantId, input.code)
    const dictionaryId = input.valueSource === 'dictionary' ? input.dictionaryId ?? null : null
    await assertDictionaryInTenant(em, tenantId, dictionaryId)
    const dimension = em.create(AccessScopeDimension, {
      tenantId,
      code: input.code,
      label: input.label,
      valueSource: input.valueSource,
      dictionaryId,
      multiValue: input.multiValue ?? true,
    })
    em.persist(dimension)
    await withUniqueViolationAs(() => em.flush(), dimensionCodeTakenError)
    await invalidateTenant(ctx, tenantId)
    return { id: dimension.id, updatedAt: dimension.updatedAt.toISOString() }
  },
  captureAfter: async (_input, result, ctx) => loadSnapshotById(ctx, result.id),
  buildLog: async ({ snapshots }) => {
    const after = (snapshots.after as AccessScopeDimensionSnapshot | undefined) ?? null
    return buildDimensionLog('access_scopes.audit.dimensions.create', 'Create access scope dimension', null, after)()
  },
  authorizeReplay: async ({ ctx, logEntry }) => {
    await assertDimensionsTenantWideAccess(ctx, ctx.auth?.tenantId ?? logEntry.tenantId ?? null)
  },
  undo: async ({ ctx, logEntry }) => {
    const after = extractUndoPayload<DimensionUndoPayload>(logEntry)?.after ?? null
    const tenantId = ctx.auth?.tenantId ?? null
    await assertDimensionsTenantWideAccess(ctx, tenantId)
    if (!after || !tenantId || after.tenantId !== tenantId) return
    const em = forkEm(ctx)
    const dimension = await findCustomDimension(em, tenantId, { id: after.id })
    if (!dimension) return
    await assertDimensionUnused(em, tenantId, dimension.code)
    dimension.deletedAt = new Date()
    await em.flush()
    await invalidateTenant(ctx, tenantId)
  },
}

const updateDimensionCommand: CommandHandler<AccessScopeDimensionUpdateInput, { id: string; updatedAt: string }> = {
  id: 'access_scopes.dimensions.update',
  replayAuthorization: { features: DIMENSIONS_MANAGE_FEATURES, tenantWide: true },
  async prepare(rawInput, ctx) {
    const input = accessScopeDimensionUpdateSchema.parse(rawInput)
    const before = await loadSnapshotById(ctx, input.id)
    return before ? { before } : {}
  },
  async execute(rawInput, ctx) {
    const input = accessScopeDimensionUpdateSchema.parse(rawInput)
    const tenantId = await requireTenantId(ctx)
    await assertDimensionsTenantWideAccess(ctx, tenantId)
    const em = forkEm(ctx)
    const dimension = await findCustomDimension(em, tenantId, { id: input.id })
    if (!dimension) return dimensionNotFound()
    const before = snapshotDimension(dimension)
    const valueSource = input.valueSource ?? before.valueSource
    const dictionaryId = valueSource === 'dictionary'
      ? (input.dictionaryId !== undefined ? input.dictionaryId : before.dictionaryId)
      : null
    if (valueSource === 'dictionary' && !dictionaryId) {
      const { translate } = await resolveTranslations()
      throw badRequest(translate('access_scopes.errors.dimensionDictionary', 'Choose a dictionary for a dictionary dimension, and none for a text dimension.'))
    }
    await assertDictionaryInTenant(em, tenantId, dictionaryId)
    applySnapshot(dimension, {
      ...before,
      label: input.label ?? before.label,
      valueSource,
      dictionaryId,
      multiValue: input.multiValue ?? before.multiValue,
    })
    await em.flush()
    await invalidateTenant(ctx, tenantId)
    return { id: dimension.id, updatedAt: dimension.updatedAt.toISOString() }
  },
  captureAfter: async (_input, result, ctx) => loadSnapshotById(ctx, result.id),
  buildLog: async ({ snapshots }) => {
    const before = (snapshots.before as AccessScopeDimensionSnapshot | undefined) ?? null
    const after = (snapshots.after as AccessScopeDimensionSnapshot | undefined) ?? null
    return buildDimensionLog('access_scopes.audit.dimensions.update', 'Update access scope dimension', before, after)()
  },
  authorizeReplay: async ({ ctx, logEntry }) => {
    await assertDimensionsTenantWideAccess(ctx, ctx.auth?.tenantId ?? logEntry.tenantId ?? null)
  },
  undo: async ({ ctx, logEntry }) => {
    const before = extractUndoPayload<DimensionUndoPayload>(logEntry)?.before ?? null
    const tenantId = ctx.auth?.tenantId ?? null
    await assertDimensionsTenantWideAccess(ctx, tenantId)
    if (!before || !tenantId || before.tenantId !== tenantId) return
    const em = forkEm(ctx)
    const dimension = await findCustomDimension(em, tenantId, { id: before.id })
    if (!dimension) return
    applySnapshot(dimension, before)
    await em.flush()
    await invalidateTenant(ctx, tenantId)
  },
}

const deleteDimensionCommand: CommandHandler<DimensionDeleteInput, { id: string }> = {
  id: 'access_scopes.dimensions.delete',
  replayAuthorization: { features: DIMENSIONS_MANAGE_FEATURES, tenantWide: true },
  async prepare(rawInput, ctx) {
    const id = typeof rawInput?.id === 'string' ? rawInput.id : null
    const before = id ? await loadSnapshotById(ctx, id) : null
    return before ? { before } : {}
  },
  async execute(rawInput, ctx) {
    const tenantId = await requireTenantId(ctx)
    await assertDimensionsTenantWideAccess(ctx, tenantId)
    const id = typeof rawInput?.id === 'string' ? rawInput.id : null
    if (!id) return dimensionNotFound()
    const em = forkEm(ctx)
    const dimension = await findCustomDimension(em, tenantId, { id })
    if (!dimension) return dimensionNotFound()
    await assertDimensionUnused(em, tenantId, dimension.code)
    dimension.deletedAt = new Date()
    await em.flush()
    await invalidateTenant(ctx, tenantId)
    return { id: dimension.id }
  },
  buildLog: async ({ snapshots }) => {
    const before = (snapshots.before as AccessScopeDimensionSnapshot | undefined) ?? null
    return buildDimensionLog('access_scopes.audit.dimensions.delete', 'Delete access scope dimension', before, null)()
  },
  authorizeReplay: async ({ ctx, logEntry }) => {
    await assertDimensionsTenantWideAccess(ctx, ctx.auth?.tenantId ?? logEntry.tenantId ?? null)
  },
  undo: async ({ ctx, logEntry }) => {
    const before = extractUndoPayload<DimensionUndoPayload>(logEntry)?.before ?? null
    const tenantId = ctx.auth?.tenantId ?? null
    await assertDimensionsTenantWideAccess(ctx, tenantId)
    if (!before || !tenantId || before.tenantId !== tenantId) return
    const em = forkEm(ctx)
    const dimension = await findAnyDimension(em, before.id, tenantId)
    if (!dimension) return
    await assertCodeAvailable(em, tenantId, dimension.code)
    applySnapshot(dimension, before)
    dimension.deletedAt = null
    await withUniqueViolationAs(() => em.flush(), dimensionCodeTakenError)
    await invalidateTenant(ctx, tenantId)
  },
}

registerCommand(createDimensionCommand)
registerCommand(updateDimensionCommand)
registerCommand(deleteDimensionCommand)

export { createDimensionCommand, updateDimensionCommand, deleteDimensionCommand }
