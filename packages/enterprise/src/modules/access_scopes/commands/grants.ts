import type { EntityManager } from '@mikro-orm/postgresql'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import type { CommandHandler, CommandRuntimeContext, CommandUndoLogEntry } from '@open-mercato/shared/lib/commands'
import { emitCrudSideEffects, emitCrudUndoSideEffects } from '@open-mercato/shared/lib/commands/helpers'
import { extractUndoPayload } from '@open-mercato/shared/lib/commands/undo'
import { badRequest, notFound } from '@open-mercato/shared/lib/crud/errors'
import type { CrudEventsConfig } from '@open-mercato/shared/lib/crud/types'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import {
  AccessScopeGrant,
  type AccessScopeGrantSource,
  type AccessScopeGrantSubjectKind,
  type AccessScopeRestrictions,
} from '../data/entities'
import {
  ACCESS_SCOPE_ALL,
  accessScopeGrantCreateSchema,
  accessScopeGrantUpdateSchema,
  type AccessScopeGrantCreateInput,
  type AccessScopeGrantUpdateInput,
} from '../data/validators'
import {
  assertGrantWithinReach,
  assertSubjectNotProtected,
  invalidateGrantCaches,
  loadGrantSubject,
  resolveAccessScopeRbac,
  type GrantShape,
  type GrantSubject,
} from '../services/grantAdministration'
import { assertKnownRestrictionDimensions } from '../services/dimensionCatalog'
import { compareCodeUnits } from '../lib/resolution'

export const ACCESS_SCOPE_GRANT_RESOURCE_KIND = 'access_scopes.grant'

export const accessScopeGrantCrudEvents: CrudEventsConfig = {
  module: 'access_scopes',
  entity: 'grant',
  persistent: true,
  buildPayload: (ctx) => ({
    id: ctx.identifiers.id,
    tenantId: ctx.identifiers.tenantId,
  }),
}

export type AccessScopeGrantSnapshot = {
  id: string
  tenantId: string
  subjectKind: AccessScopeGrantSubjectKind
  subjectId: string
  featurePatterns: string[] | null
  organizationIds: string[] | null
  includeDescendants: boolean
  replacesGeneral: boolean
  restrictions: AccessScopeRestrictions
  source: AccessScopeGrantSource
  note: string | null
  updatedAt: string
}

type GrantUndoPayload = {
  before?: AccessScopeGrantSnapshot | null
  after?: AccessScopeGrantSnapshot | null
}

type GrantDeleteInput = { id: string }

export function snapshotGrant(grant: AccessScopeGrant): AccessScopeGrantSnapshot {
  return {
    id: grant.id,
    tenantId: grant.tenantId,
    subjectKind: grant.subjectKind,
    subjectId: grant.subjectId,
    featurePatterns: grant.featurePatterns ? [...grant.featurePatterns] : null,
    organizationIds: grant.organizationIds ? [...grant.organizationIds] : null,
    includeDescendants: grant.includeDescendants === true,
    replacesGeneral: grant.replacesGeneral === true,
    restrictions: grant.restrictions && typeof grant.restrictions === 'object' ? { ...grant.restrictions } : {},
    source: grant.source,
    note: grant.note ?? null,
    updatedAt: grant.updatedAt instanceof Date ? grant.updatedAt.toISOString() : String(grant.updatedAt),
  }
}

function toShape(grant: Pick<AccessScopeGrantSnapshot, 'featurePatterns' | 'organizationIds' | 'includeDescendants' | 'restrictions'>): GrantShape {
  return {
    featurePatterns: grant.featurePatterns,
    organizationIds: grant.organizationIds,
    includeDescendants: grant.includeDescendants,
    restrictions: grant.restrictions,
  }
}

function releasedGrantShape(
  before: AccessScopeGrantSnapshot,
  next: AccessScopeGrantSnapshot | null,
): GrantShape | null {
  const releasesCompanies = next === null
    ? before.replacesGeneral
    : (before.replacesGeneral && !next.replacesGeneral) || (before.organizationIds !== null && next.organizationIds === null)
  const kept: AccessScopeRestrictions = next?.restrictions ?? {}
  const releasedDimensions = Object.keys(before.restrictions)
    .filter((dimension) => !Object.prototype.hasOwnProperty.call(kept, dimension))
    .sort(compareCodeUnits)
  if (!releasesCompanies && releasedDimensions.length === 0) return null
  const restrictions: AccessScopeRestrictions = { ...kept }
  for (const dimension of releasedDimensions) restrictions[dimension] = [ACCESS_SCOPE_ALL]
  const current = next ?? before
  return {
    featurePatterns: before.featurePatterns,
    organizationIds: releasesCompanies ? [ACCESS_SCOPE_ALL] : current.organizationIds,
    includeDescendants: releasesCompanies ? false : current.includeDescendants,
    restrictions,
  }
}

function changeShapes(before: AccessScopeGrantSnapshot, next: AccessScopeGrantSnapshot | null): GrantShape[] {
  const released = releasedGrantShape(before, next)
  return [toShape(before), ...(next ? [toShape(next)] : []), ...(released ? [released] : [])]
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

async function grantNotFound(): Promise<never> {
  const { translate } = await resolveTranslations()
  throw notFound(translate('access_scopes.errors.grantNotFound', 'Access scope grant not found.'))
}

async function authorizeGrantChange(
  ctx: CommandRuntimeContext,
  em: EntityManager,
  subject: GrantSubject,
  shapes: readonly GrantShape[],
): Promise<void> {
  const actorUserId = ctx.auth?.sub ?? null
  await assertSubjectNotProtected({
    em,
    rbacService: ctx.container.resolve<RbacService>('rbacService'),
    actorUserId,
    subject,
  })
  await assertGrantWithinReach({ em, rbacService: resolveAccessScopeRbac(ctx.container), actorUserId, subject, shapes })
}

async function findLiveGrant(em: EntityManager, id: string, tenantId: string): Promise<AccessScopeGrant | null> {
  return em.findOne(AccessScopeGrant, { id, tenantId, deletedAt: null })
}

async function emitGrantSideEffects(
  ctx: CommandRuntimeContext,
  action: 'created' | 'updated' | 'deleted',
  grant: AccessScopeGrant,
  undo = false,
): Promise<void> {
  const dataEngine = ctx.container.resolve<DataEngine>('dataEngine')
  const options = {
    dataEngine,
    action,
    entity: grant,
    identifiers: { id: grant.id, tenantId: grant.tenantId, organizationId: null },
    events: accessScopeGrantCrudEvents,
  }
  if (undo) await emitCrudUndoSideEffects(options)
  else await emitCrudSideEffects(options)
}

async function invalidateForSubject(ctx: CommandRuntimeContext, subject: Pick<GrantSubject, 'tenantId' | 'userId'>): Promise<void> {
  await invalidateGrantCaches(ctx.container, { tenantId: subject.tenantId, userId: subject.userId })
}

async function resolveSubjectForInvalidation(
  em: EntityManager,
  snapshot: Pick<AccessScopeGrantSnapshot, 'tenantId' | 'subjectKind' | 'subjectId'>,
): Promise<Pick<GrantSubject, 'tenantId' | 'userId'>> {
  if (snapshot.subjectKind === 'user') return { tenantId: snapshot.tenantId, userId: snapshot.subjectId }
  if (snapshot.subjectKind === 'role') return { tenantId: snapshot.tenantId, userId: null }
  try {
    const subject = await loadGrantSubject(em, snapshot.tenantId, snapshot.subjectKind, snapshot.subjectId)
    return { tenantId: subject.tenantId, userId: subject.userId }
  } catch {
    return { tenantId: snapshot.tenantId, userId: null }
  }
}

function applySnapshot(grant: AccessScopeGrant, snapshot: AccessScopeGrantSnapshot): void {
  grant.featurePatterns = snapshot.featurePatterns ? [...snapshot.featurePatterns] : null
  grant.organizationIds = snapshot.organizationIds ? [...snapshot.organizationIds] : null
  grant.includeDescendants = snapshot.includeDescendants
  grant.replacesGeneral = snapshot.replacesGeneral
  grant.restrictions = { ...snapshot.restrictions }
  grant.source = snapshot.source
  grant.note = snapshot.note
}

function buildGrantLog(
  actionKey: string,
  fallback: string,
  before: AccessScopeGrantSnapshot | null,
  after: AccessScopeGrantSnapshot | null,
) {
  return async () => {
    const { translate } = await resolveTranslations()
    const subject = after ?? before
    return {
      actionLabel: translate(actionKey, fallback),
      resourceKind: ACCESS_SCOPE_GRANT_RESOURCE_KIND,
      resourceId: subject?.id ?? null,
      tenantId: subject?.tenantId ?? null,
      organizationId: null,
      snapshotBefore: before,
      snapshotAfter: after,
      payload: { undo: { before, after } satisfies GrantUndoPayload },
    }
  }
}

async function authorizeReplayOfLog(ctx: CommandRuntimeContext, logEntry: CommandUndoLogEntry): Promise<void> {
  const payload = extractUndoPayload<GrantUndoPayload>(logEntry)
  const snapshots = [payload?.before, payload?.after].filter((entry): entry is AccessScopeGrantSnapshot => !!entry)
  if (!snapshots.length) return
  const tenantId = await requireTenantId(ctx)
  if (snapshots.some((snapshot) => snapshot.tenantId !== tenantId)) await grantNotFound()
  const em = forkEm(ctx)
  const subject = await loadGrantSubject(em, tenantId, snapshots[0].subjectKind, snapshots[0].subjectId)
  await authorizeGrantChange(ctx, em, subject, snapshots.map(toShape))
}

const createGrantCommand: CommandHandler<AccessScopeGrantCreateInput, { id: string; updatedAt: string }> = {
  id: 'access_scopes.grants.create',
  async execute(rawInput, ctx) {
    const input = accessScopeGrantCreateSchema.parse(rawInput)
    const tenantId = await requireTenantId(ctx)
    const em = forkEm(ctx)
    const subject = await loadGrantSubject(em, tenantId, input.subjectKind, input.subjectId)
    const shape: GrantShape = {
      featurePatterns: input.featurePatterns ?? null,
      organizationIds: input.organizationIds ?? null,
      includeDescendants: input.includeDescendants ?? false,
      restrictions: input.restrictions ?? {},
    }
    await assertKnownRestrictionDimensions(em, tenantId, shape.restrictions)
    await authorizeGrantChange(ctx, em, subject, [shape])
    const grant = em.create(AccessScopeGrant, {
      tenantId,
      subjectKind: input.subjectKind,
      subjectId: input.subjectId,
      featurePatterns: shape.featurePatterns,
      organizationIds: shape.organizationIds,
      includeDescendants: shape.includeDescendants,
      replacesGeneral: input.replacesGeneral ?? false,
      restrictions: shape.restrictions,
      source: input.source ?? 'manual',
      note: input.note ?? null,
    })
    em.persist(grant)
    await em.flush()
    await emitGrantSideEffects(ctx, 'created', grant)
    await invalidateForSubject(ctx, subject)
    return { id: grant.id, updatedAt: grant.updatedAt.toISOString() }
  },
  captureAfter: async (_input, result, ctx) => {
    const grant = await forkEm(ctx).findOne(AccessScopeGrant, { id: result.id, ...(ctx.auth?.tenantId ? { tenantId: ctx.auth.tenantId } : {}) })
    return grant ? snapshotGrant(grant) : null
  },
  buildLog: async ({ snapshots }) => {
    const after = (snapshots.after as AccessScopeGrantSnapshot | undefined) ?? null
    return buildGrantLog('access_scopes.audit.grants.create', 'Create access scope grant', null, after)()
  },
  authorizeReplay: async ({ ctx, logEntry }) => authorizeReplayOfLog(ctx, logEntry),
  undo: async ({ ctx, logEntry }) => {
    const payload = extractUndoPayload<GrantUndoPayload>(logEntry)
    const id = payload?.after?.id ?? logEntry.resourceId ?? null
    if (!id) return
    const em = forkEm(ctx)
    const tenantId = payload?.after?.tenantId ?? ctx.auth?.tenantId ?? null
    if (!tenantId) return
    const grant = await em.findOne(AccessScopeGrant, { id, tenantId, deletedAt: null })
    if (!grant) return
    grant.deletedAt = new Date()
    await em.flush()
    await emitGrantSideEffects(ctx, 'deleted', grant, true)
    await invalidateForSubject(ctx, await resolveSubjectForInvalidation(em, snapshotGrant(grant)))
  },
}

const updateGrantCommand: CommandHandler<AccessScopeGrantUpdateInput, { id: string; updatedAt: string }> = {
  id: 'access_scopes.grants.update',
  async prepare(rawInput, ctx) {
    const input = accessScopeGrantUpdateSchema.parse(rawInput)
    const tenantId = ctx.auth?.tenantId ?? null
    if (!tenantId) return {}
    const grant = await findLiveGrant(forkEm(ctx), input.id, tenantId)
    return grant ? { before: snapshotGrant(grant) } : {}
  },
  async execute(rawInput, ctx) {
    const input = accessScopeGrantUpdateSchema.parse(rawInput)
    const tenantId = await requireTenantId(ctx)
    const em = forkEm(ctx)
    const grant = await findLiveGrant(em, input.id, tenantId)
    if (!grant) return grantNotFound()
    const before = snapshotGrant(grant)
    const next: AccessScopeGrantSnapshot = {
      ...before,
      featurePatterns: input.featurePatterns !== undefined ? input.featurePatterns : before.featurePatterns,
      organizationIds: input.organizationIds !== undefined ? input.organizationIds : before.organizationIds,
      includeDescendants: input.includeDescendants ?? before.includeDescendants,
      replacesGeneral: input.replacesGeneral ?? before.replacesGeneral,
      restrictions: input.restrictions ?? before.restrictions,
      note: input.note !== undefined ? input.note : before.note,
    }
    if (input.restrictions !== undefined) await assertKnownRestrictionDimensions(em, tenantId, input.restrictions)
    const subject = await loadGrantSubject(em, tenantId, grant.subjectKind, grant.subjectId)
    await authorizeGrantChange(ctx, em, subject, changeShapes(before, next))
    applySnapshot(grant, next)
    await em.flush()
    await emitGrantSideEffects(ctx, 'updated', grant)
    await invalidateForSubject(ctx, subject)
    return { id: grant.id, updatedAt: grant.updatedAt.toISOString() }
  },
  captureAfter: async (_input, result, ctx) => {
    const grant = await forkEm(ctx).findOne(AccessScopeGrant, { id: result.id, ...(ctx.auth?.tenantId ? { tenantId: ctx.auth.tenantId } : {}) })
    return grant ? snapshotGrant(grant) : null
  },
  buildLog: async ({ snapshots }) => {
    const before = (snapshots.before as AccessScopeGrantSnapshot | undefined) ?? null
    const after = (snapshots.after as AccessScopeGrantSnapshot | undefined) ?? null
    return buildGrantLog('access_scopes.audit.grants.update', 'Update access scope grant', before, after)()
  },
  authorizeReplay: async ({ ctx, logEntry }) => authorizeReplayOfLog(ctx, logEntry),
  undo: async ({ ctx, logEntry }) => {
    const before = extractUndoPayload<GrantUndoPayload>(logEntry)?.before ?? null
    if (!before) return
    const em = forkEm(ctx)
    const grant = await em.findOne(AccessScopeGrant, { id: before.id, tenantId: before.tenantId })
    if (!grant) return
    applySnapshot(grant, before)
    grant.deletedAt = null
    await em.flush()
    await emitGrantSideEffects(ctx, 'updated', grant, true)
    await invalidateForSubject(ctx, await resolveSubjectForInvalidation(em, before))
  },
}

const deleteGrantCommand: CommandHandler<GrantDeleteInput, { id: string }> = {
  id: 'access_scopes.grants.delete',
  async prepare(rawInput, ctx) {
    const tenantId = ctx.auth?.tenantId ?? null
    const id = typeof rawInput?.id === 'string' ? rawInput.id : null
    if (!tenantId || !id) return {}
    const grant = await findLiveGrant(forkEm(ctx), id, tenantId)
    return grant ? { before: snapshotGrant(grant) } : {}
  },
  async execute(rawInput, ctx) {
    const tenantId = await requireTenantId(ctx)
    const id = typeof rawInput?.id === 'string' ? rawInput.id : null
    if (!id) return grantNotFound()
    const em = forkEm(ctx)
    const grant = await findLiveGrant(em, id, tenantId)
    if (!grant) return grantNotFound()
    const before = snapshotGrant(grant)
    const subject = await loadGrantSubject(em, tenantId, grant.subjectKind, grant.subjectId)
    await authorizeGrantChange(ctx, em, subject, changeShapes(before, null))
    grant.deletedAt = new Date()
    await em.flush()
    await emitGrantSideEffects(ctx, 'deleted', grant)
    await invalidateForSubject(ctx, subject)
    return { id: grant.id }
  },
  buildLog: async ({ snapshots }) => {
    const before = (snapshots.before as AccessScopeGrantSnapshot | undefined) ?? null
    return buildGrantLog('access_scopes.audit.grants.delete', 'Delete access scope grant', before, null)()
  },
  authorizeReplay: async ({ ctx, logEntry }) => authorizeReplayOfLog(ctx, logEntry),
  undo: async ({ ctx, logEntry }) => {
    const before = extractUndoPayload<GrantUndoPayload>(logEntry)?.before ?? null
    if (!before) return
    const em = forkEm(ctx)
    const grant = await em.findOne(AccessScopeGrant, { id: before.id, tenantId: before.tenantId })
    if (!grant) return
    applySnapshot(grant, before)
    grant.deletedAt = null
    await em.flush()
    await emitGrantSideEffects(ctx, 'created', grant, true)
    await invalidateForSubject(ctx, await resolveSubjectForInvalidation(em, before))
  },
}

registerCommand(createGrantCommand)
registerCommand(updateGrantCommand)
registerCommand(deleteGrantCommand)

export { createGrantCommand, updateGrantCommand, deleteGrantCommand }
