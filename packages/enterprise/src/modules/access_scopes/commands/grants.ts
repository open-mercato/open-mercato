import type { EntityManager } from '@mikro-orm/postgresql'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import type { CommandHandler, CommandReplayScopeResolver, CommandRuntimeContext, CommandUndoLogEntry } from '@open-mercato/shared/lib/commands'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import { emitCrudSideEffects, emitCrudUndoSideEffects } from '@open-mercato/shared/lib/commands/helpers'
import { extractUndoPayload } from '@open-mercato/shared/lib/commands/undo'
import { badRequest, CrudHttpError, notFound } from '@open-mercato/shared/lib/crud/errors'
import type { CrudEventsConfig } from '@open-mercato/shared/lib/crud/types'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import { acquireAdvisoryXactLock } from '@open-mercato/shared/lib/db/advisoryLock'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { getConcreteFeatureIds } from '@open-mercato/shared/security/enabledModulesRegistry'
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
  type GrantTransition,
} from '../services/grantAdministration'
import { assertKnownRestrictionDimensions } from '../services/dimensionCatalog'
import { listProposalFeatures } from '../lib/antiEscalation'
import { compareCodeUnits, isWildcardFeature, patternsCoverFeature } from '../lib/resolution'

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
  roleId: string | null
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
    roleId: grant.roleId ?? null,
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

function droppedFeaturePatterns(
  subject: GrantSubject,
  before: AccessScopeGrantSnapshot,
  next: AccessScopeGrantSnapshot,
): string[] {
  if (next.featurePatterns === null) return []
  const beforeFeatures = listProposalFeatures({
    subjectKind: subject.kind,
    subjectFeatures: subject.roleFeatures,
    featurePatterns: before.featurePatterns,
    organizationIds: null,
    includeDescendants: false,
    restrictions: {},
  })
  const concreteCatalog = getConcreteFeatureIds()
  const dropped = new Set<string>()
  for (const feature of beforeFeatures) {
    if (patternsCoverFeature(feature, next.featurePatterns)) continue
    if (!isWildcardFeature(feature)) {
      dropped.add(feature)
      continue
    }
    const matchingConcrete = concreteCatalog.filter((candidate) => patternsCoverFeature(candidate, [feature]))
    if (matchingConcrete.length === 0) {
      dropped.add(feature)
      continue
    }
    for (const candidate of matchingConcrete) {
      if (!patternsCoverFeature(candidate, next.featurePatterns)) dropped.add(candidate)
    }
  }
  return Array.from(dropped).sort(compareCodeUnits)
}

function releasedGrantShapes(
  subject: GrantSubject,
  before: AccessScopeGrantSnapshot,
  next: AccessScopeGrantSnapshot | null,
): GrantShape[] {
  const shapes: GrantShape[] = []
  const releasesCompanies = next === null
    ? before.replacesGeneral
    : (before.replacesGeneral && !next.replacesGeneral) || (before.organizationIds !== null && next.organizationIds === null)
  const kept: AccessScopeRestrictions = next?.restrictions ?? {}
  const releasedDimensions = Object.keys(before.restrictions)
    .filter((dimension) => !Object.prototype.hasOwnProperty.call(kept, dimension))
    .sort(compareCodeUnits)
  if (releasesCompanies || releasedDimensions.length > 0) {
    const restrictions: AccessScopeRestrictions = { ...kept }
    for (const dimension of releasedDimensions) restrictions[dimension] = [ACCESS_SCOPE_ALL]
    const current = next ?? before
    shapes.push({
      featurePatterns: before.featurePatterns,
      organizationIds: releasesCompanies ? [ACCESS_SCOPE_ALL] : current.organizationIds,
      includeDescendants: releasesCompanies ? false : current.includeDescendants,
      restrictions,
    })
  }
  if (next !== null && (before.replacesGeneral || Object.keys(before.restrictions).length > 0)) {
    const dropped = droppedFeaturePatterns(subject, before, next)
    if (dropped.length > 0) {
      const restrictions: AccessScopeRestrictions = {}
      for (const dimension of Object.keys(before.restrictions).sort(compareCodeUnits)) {
        restrictions[dimension] = [ACCESS_SCOPE_ALL]
      }
      shapes.push({
        featurePatterns: dropped,
        organizationIds: before.replacesGeneral ? [ACCESS_SCOPE_ALL] : next.organizationIds,
        includeDescendants: before.replacesGeneral ? false : next.includeDescendants,
        restrictions,
      })
    }
  }
  return shapes
}

async function restoredFallbackShapesOnDelete(
  em: EntityManager,
  subject: GrantSubject,
  deleted: AccessScopeGrantSnapshot,
): Promise<GrantShape[]> {
  if (subject.kind === 'user' || subject.orphaned) return []
  const roleId = subject.roleIds[0] ?? deleted.roleId ?? (subject.kind === 'role' ? subject.id : null)
  if (!roleId) return []
  if (subject.kind === 'role_assignment') {
    const remainingAssignment = await findOneWithDecryption(em, AccessScopeGrant, {
      tenantId: subject.tenantId,
      subjectKind: 'role_assignment',
      subjectId: subject.id,
      roleId,
      deletedAt: null,
      id: { $ne: deleted.id },
    }, {}, { tenantId: subject.tenantId, organizationId: null })
    if (remainingAssignment) return []
    const roleGrants = await findWithDecryption(em, AccessScopeGrant, {
      tenantId: subject.tenantId,
      subjectKind: 'role',
      subjectId: roleId,
      deletedAt: null,
    }, {}, { tenantId: subject.tenantId, organizationId: null })
    if (roleGrants.length > 0) {
      return roleGrants.map((grant) => toShape(snapshotGrant(grant)))
    }
    return [{
      featurePatterns: null,
      organizationIds: null,
      includeDescendants: true,
      restrictions: {},
    }]
  }
  const remainingRoleGrant = await findOneWithDecryption(em, AccessScopeGrant, {
    tenantId: subject.tenantId,
    subjectKind: 'role',
    subjectId: subject.id,
    deletedAt: null,
    id: { $ne: deleted.id },
  }, {}, { tenantId: subject.tenantId, organizationId: null })
  if (remainingRoleGrant) return []
  return [{
    featurePatterns: null,
    organizationIds: null,
    includeDescendants: true,
    restrictions: {},
  }]
}

async function displacedRoleGrantShapesOnCreate(
  em: EntityManager,
  subject: GrantSubject,
  created: AccessScopeGrantSnapshot,
): Promise<GrantShape[]> {
  if (subject.kind !== 'role_assignment') return []
  const roleId = subject.roleIds[0] ?? created.roleId ?? null
  if (!roleId) return []
  const existingAssignment = await findOneWithDecryption(em, AccessScopeGrant, {
    tenantId: subject.tenantId,
    subjectKind: 'role_assignment',
    subjectId: subject.id,
    roleId,
    deletedAt: null,
    ...(created.id ? { id: { $ne: created.id } } : {}),
  }, {}, { tenantId: subject.tenantId, organizationId: null })
  if (existingAssignment) return []
  const roleGrants = await findWithDecryption(em, AccessScopeGrant, {
    tenantId: subject.tenantId,
    subjectKind: 'role',
    subjectId: roleId,
    deletedAt: null,
  }, {}, { tenantId: subject.tenantId, organizationId: null })
  const shapes: GrantShape[] = []
  for (const roleGrant of roleGrants) {
    shapes.push(...releasedGrantShapes(subject, snapshotGrant(roleGrant), created))
  }
  return shapes
}

async function buildChangeShapesForTransition(
  em: EntityManager,
  subject: GrantSubject,
  before: AccessScopeGrantSnapshot | null,
  next: AccessScopeGrantSnapshot | null,
): Promise<GrantShape[]> {
  const shapes: GrantShape[] = []
  if (before) shapes.push(toShape(before))
  if (next) shapes.push(toShape(next))
  if (before) {
    shapes.push(...releasedGrantShapes(subject, before, next))
    if (next === null) {
      shapes.push(...await restoredFallbackShapesOnDelete(em, subject, before))
    }
  } else if (next) {
    shapes.push(...await displacedRoleGrantShapesOnCreate(em, subject, next))
  }
  return shapes
}

function forkEm(ctx: CommandRuntimeContext): EntityManager {
  return ctx.container.resolve<EntityManager>('em').fork()
}

/**
 * Serializes grant changes of one tenant. Authorization compares a change with sibling grants of the same
 * user and role, so the comparison and the write must not interleave with another grant change.
 */
async function withGrantLock(
  em: EntityManager,
  tenantId: string,
  label: string,
  authorize: () => Promise<void>,
  apply: () => void,
): Promise<void> {
  await withAtomicFlush(em, [
    async () => {
      await acquireAdvisoryXactLock(em, `access_scopes_grants:${tenantId}`)
      await authorize()
    },
    apply,
  ], { transaction: true, label })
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
  transition?: GrantTransition,
): Promise<void> {
  const actorUserId = ctx.auth?.sub ?? null
  await assertSubjectNotProtected({
    em,
    rbacService: ctx.container.resolve<RbacService>('rbacService'),
    actorUserId,
    subject,
  })
  await assertGrantWithinReach({ em, rbacService: resolveAccessScopeRbac(ctx.container), actorUserId, subject, shapes, transition })
}

async function findLiveGrant(em: EntityManager, id: string, tenantId: string): Promise<AccessScopeGrant | null> {
  return findOneWithDecryption(em, AccessScopeGrant, { id, tenantId, deletedAt: null }, {}, { tenantId, organizationId: null })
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

function resolveSubjectForInvalidation(
  snapshot: Pick<AccessScopeGrantSnapshot, 'tenantId' | 'subjectKind' | 'subjectId'>,
): Pick<GrantSubject, 'tenantId' | 'userId'> {
  if (snapshot.subjectKind === 'role') return { tenantId: snapshot.tenantId, userId: null }
  return { tenantId: snapshot.tenantId, userId: snapshot.subjectId }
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

const GRANTS_MANAGE_FEATURES = ['access_scopes.grants.manage', 'auth.users.edit'] as const

/**
 * Grant logs carry no company. An administrator limited to some companies may still replay their own change;
 * `authorizeReplayOfLog` then checks it against their reach. Changes of others need tenant-wide access.
 */
const resolveGrantReplayScope: CommandReplayScopeResolver = ({ ctx, logEntry }) => ({
  tenantId: logEntry.tenantId ?? ctx.auth?.tenantId ?? null,
  organizationId: null,
  personalNullOrgSelfReplay: true,
})

async function authorizeReplayOfLog(
  ctx: CommandRuntimeContext,
  logEntry: CommandUndoLogEntry,
  operation: 'undo' | 'redo',
  commandKind: 'create' | 'update' | 'delete',
  lockedEm?: EntityManager,
): Promise<void> {
  const tenantId = await requireTenantId(ctx)
  const payload = extractUndoPayload<GrantUndoPayload>(logEntry)
  const before = payload?.before ?? null
  const after = payload?.after ?? null

  let fromSnapshot: AccessScopeGrantSnapshot | null = null
  let toSnapshot: AccessScopeGrantSnapshot | null = null
  if (commandKind === 'create') {
    if (!after) {
      const { translate } = await resolveTranslations()
      throw new CrudHttpError(403, {
        error: translate('access_scopes.errors.escalation', 'You cannot grant access beyond your own access scope.'),
        code: 'ACCESS_SCOPE_ESCALATION',
      })
    }
    if (operation === 'undo') {
      fromSnapshot = after
      toSnapshot = null
    } else {
      fromSnapshot = null
      toSnapshot = after
    }
  } else if (commandKind === 'delete') {
    if (!before) {
      const { translate } = await resolveTranslations()
      throw new CrudHttpError(403, {
        error: translate('access_scopes.errors.escalation', 'You cannot grant access beyond your own access scope.'),
        code: 'ACCESS_SCOPE_ESCALATION',
      })
    }
    if (operation === 'undo') {
      fromSnapshot = null
      toSnapshot = before
    } else {
      fromSnapshot = before
      toSnapshot = null
    }
  } else {
    if (!before || !after) {
      const { translate } = await resolveTranslations()
      throw new CrudHttpError(403, {
        error: translate('access_scopes.errors.escalation', 'You cannot grant access beyond your own access scope.'),
        code: 'ACCESS_SCOPE_ESCALATION',
      })
    }
    if (operation === 'undo') {
      fromSnapshot = after
      toSnapshot = before
    } else {
      fromSnapshot = before
      toSnapshot = after
    }
  }

  const snapshots = [fromSnapshot, toSnapshot].filter((entry): entry is AccessScopeGrantSnapshot => !!entry)
  if (snapshots.some((snapshot) => snapshot.tenantId !== tenantId)) await grantNotFound()

  const rbacService = resolveAccessScopeRbac(ctx.container)
  const actorUserId = ctx.auth?.sub ?? null
  if (actorUserId && typeof rbacService.userHasAllFeatures === 'function') {
    const canManage = await rbacService.userHasAllFeatures(actorUserId, [...GRANTS_MANAGE_FEATURES], {
      tenantId,
      organizationId: null,
    })
    if (!canManage) {
      const { translate } = await resolveTranslations()
      throw new CrudHttpError(403, {
        error: translate('access_scopes.errors.escalation', 'You cannot grant access beyond your own access scope.'),
        code: 'ACCESS_SCOPE_ESCALATION',
      })
    }
  }

  const em = lockedEm ?? forkEm(ctx)
  if (toSnapshot !== null) {
    await assertKnownRestrictionDimensions(em, tenantId, toSnapshot.restrictions)
  }
  const reference = snapshots[0]
  const liveGrant = await findLiveGrant(em, reference.id, tenantId)
  const currentLive = liveGrant ? snapshotGrant(liveGrant) : null
  if (operation === 'undo') {
    if (commandKind === 'update') {
      if (!currentLive || (after?.updatedAt && currentLive.updatedAt !== after.updatedAt)) {
        const { translate } = await resolveTranslations()
        throw new CrudHttpError(409, {
          error: translate('access_scopes.errors.grantUndoConflict', 'This grant was deleted or modified and cannot be undone.'),
          code: 'ACCESS_SCOPE_REPLAY_CONFLICT',
        })
      }
    } else if (commandKind === 'delete') {
      if (currentLive) {
        const { translate } = await resolveTranslations()
        throw new CrudHttpError(409, {
          error: translate('access_scopes.errors.grantUndoConflict', 'This grant is already active and cannot be restored.'),
          code: 'ACCESS_SCOPE_REPLAY_CONFLICT',
        })
      }
    } else if (commandKind === 'create') {
      if (currentLive && after?.updatedAt && currentLive.updatedAt !== after.updatedAt) {
        const { translate } = await resolveTranslations()
        throw new CrudHttpError(409, {
          error: translate('access_scopes.errors.grantUndoConflict', 'This grant was modified and cannot be undone.'),
          code: 'ACCESS_SCOPE_REPLAY_CONFLICT',
        })
      }
    }
  }
  const subject = await loadGrantSubject(
    em,
    tenantId,
    reference.subjectKind,
    reference.subjectId,
    reference.roleId ?? null,
    { allowOrphaned: toSnapshot === null },
  )
  const shapes = await buildChangeShapesForTransition(em, subject, fromSnapshot, toSnapshot)
  if (!currentLive && toSnapshot && fromSnapshot !== null) {
    shapes.push(...await buildChangeShapesForTransition(em, subject, null, toSnapshot))
  } else if (currentLive && (!fromSnapshot || currentLive.updatedAt !== fromSnapshot.updatedAt)) {
    shapes.push(...await buildChangeShapesForTransition(em, subject, currentLive, toSnapshot))
  }
  await authorizeGrantChange(ctx, em, subject, shapes, { before: currentLive ?? fromSnapshot, next: toSnapshot })
}

const createGrantCommand: CommandHandler<AccessScopeGrantCreateInput, { id: string; updatedAt: string }> = {
  id: 'access_scopes.grants.create',
  replayAuthorization: { features: GRANTS_MANAGE_FEATURES, resolveScope: resolveGrantReplayScope },
  async execute(rawInput, ctx) {
    const input = accessScopeGrantCreateSchema.parse(rawInput)
    const tenantId = await requireTenantId(ctx)
    const em = forkEm(ctx)
    const shape: GrantShape = {
      featurePatterns: input.featurePatterns ?? null,
      organizationIds: input.organizationIds ?? null,
      includeDescendants: input.includeDescendants ?? false,
      restrictions: input.restrictions ?? {},
    }
    const candidate: AccessScopeGrantSnapshot = {
      id: '',
      tenantId,
      subjectKind: input.subjectKind,
      subjectId: input.subjectId,
      roleId: input.subjectKind === 'role_assignment' ? input.roleId ?? null : null,
      featurePatterns: shape.featurePatterns,
      organizationIds: shape.organizationIds,
      includeDescendants: shape.includeDescendants,
      replacesGeneral: input.replacesGeneral ?? false,
      restrictions: shape.restrictions,
      source: input.source ?? 'manual',
      note: input.note ?? null,
      updatedAt: '',
    }
    let created: AccessScopeGrant | null = null
    await withGrantLock(em, tenantId, 'access_scopes.grants.create', async () => {
      const subject = await loadGrantSubject(em, tenantId, input.subjectKind, input.subjectId, input.roleId ?? null)
      await assertKnownRestrictionDimensions(em, tenantId, shape.restrictions)
      await authorizeGrantChange(ctx, em, subject, await buildChangeShapesForTransition(em, subject, null, candidate), {
        before: null,
        next: candidate,
      })
    }, () => {
      created = em.create(AccessScopeGrant, {
        tenantId,
        subjectKind: input.subjectKind,
        subjectId: input.subjectId,
        roleId: input.subjectKind === 'role_assignment' ? input.roleId ?? null : null,
        featurePatterns: shape.featurePatterns,
        organizationIds: shape.organizationIds,
        includeDescendants: shape.includeDescendants,
        replacesGeneral: input.replacesGeneral ?? false,
        restrictions: shape.restrictions,
        source: input.source ?? 'manual',
        note: input.note ?? null,
      })
      em.persist(created)
    })
    const grant = created as AccessScopeGrant | null
    if (!grant) throw new Error('[internal] access scope grant was not created')
    await emitGrantSideEffects(ctx, 'created', grant)
    await invalidateForSubject(ctx, resolveSubjectForInvalidation(candidate))
    return { id: grant.id, updatedAt: grant.updatedAt.toISOString() }
  },
  captureAfter: async (_input, result, ctx) => {
    const grant = await findOneWithDecryption(forkEm(ctx), AccessScopeGrant, { id: result.id, ...(ctx.auth?.tenantId ? { tenantId: ctx.auth.tenantId } : {}) }, {}, { tenantId: ctx.auth?.tenantId ?? null, organizationId: null })
    return grant ? snapshotGrant(grant) : null
  },
  buildLog: async ({ snapshots }) => {
    const after = (snapshots.after as AccessScopeGrantSnapshot | undefined) ?? null
    return buildGrantLog('access_scopes.audit.grants.create', 'Create access scope grant', null, after)()
  },
  authorizeReplay: async ({ operation, ctx, logEntry }) => authorizeReplayOfLog(ctx, logEntry, operation, 'create'),
  undo: async ({ ctx, logEntry }) => {
    const payload = extractUndoPayload<GrantUndoPayload>(logEntry)
    const id = payload?.after?.id ?? logEntry.resourceId ?? null
    if (!id) return
    const tenantId = await requireTenantId(ctx)
    if (payload?.after?.tenantId && payload.after.tenantId !== tenantId) await grantNotFound()
    const em = forkEm(ctx)
    let target: AccessScopeGrant | null = null
    await withGrantLock(em, tenantId, 'access_scopes.grants.create.undo', async () => {
      target = await findLiveGrant(em, id, tenantId)
      if (!target) return
      if (payload?.after?.updatedAt && target.updatedAt.toISOString() !== payload.after.updatedAt) {
        const { translate } = await resolveTranslations()
        throw new CrudHttpError(409, {
          error: translate('access_scopes.errors.grantUndoConflict', 'This grant was modified and cannot be undone.'),
          code: 'ACCESS_SCOPE_REPLAY_CONFLICT',
        })
      }
      await authorizeReplayOfLog(ctx, logEntry, 'undo', 'create', em)
    }, () => {
      if (target) target.deletedAt = new Date()
    })
    const grant = target as AccessScopeGrant | null
    if (!grant) return
    await emitGrantSideEffects(ctx, 'deleted', grant, true)
    await invalidateForSubject(ctx, resolveSubjectForInvalidation(snapshotGrant(grant)))
  },
}

const updateGrantCommand: CommandHandler<AccessScopeGrantUpdateInput, { id: string; updatedAt: string }> = {
  id: 'access_scopes.grants.update',
  replayAuthorization: { features: GRANTS_MANAGE_FEATURES, resolveScope: resolveGrantReplayScope },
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
    let change: { grant: AccessScopeGrant; next: AccessScopeGrantSnapshot } | null = null
    await withGrantLock(em, tenantId, 'access_scopes.grants.update', async () => {
      const stored = await findLiveGrant(em, input.id, tenantId)
      if (!stored) return grantNotFound()
      const before = snapshotGrant(stored)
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
      const subject = await loadGrantSubject(em, tenantId, stored.subjectKind, stored.subjectId, stored.roleId ?? null)
      await authorizeGrantChange(ctx, em, subject, await buildChangeShapesForTransition(em, subject, before, next), {
        before,
        next,
      })
      change = { grant: stored, next }
    }, () => {
      if (change) applySnapshot(change.grant, change.next)
    })
    const applied = change as { grant: AccessScopeGrant; next: AccessScopeGrantSnapshot } | null
    if (!applied) return grantNotFound()
    const { grant } = applied
    await emitGrantSideEffects(ctx, 'updated', grant)
    await invalidateForSubject(ctx, resolveSubjectForInvalidation(applied.next))
    return { id: grant.id, updatedAt: grant.updatedAt.toISOString() }
  },
  captureAfter: async (_input, result, ctx) => {
    const grant = await findOneWithDecryption(forkEm(ctx), AccessScopeGrant, { id: result.id, ...(ctx.auth?.tenantId ? { tenantId: ctx.auth.tenantId } : {}) }, {}, { tenantId: ctx.auth?.tenantId ?? null, organizationId: null })
    return grant ? snapshotGrant(grant) : null
  },
  buildLog: async ({ snapshots }) => {
    const before = (snapshots.before as AccessScopeGrantSnapshot | undefined) ?? null
    const after = (snapshots.after as AccessScopeGrantSnapshot | undefined) ?? null
    return buildGrantLog('access_scopes.audit.grants.update', 'Update access scope grant', before, after)()
  },
  authorizeReplay: async ({ operation, ctx, logEntry }) => authorizeReplayOfLog(ctx, logEntry, operation, 'update'),
  undo: async ({ ctx, logEntry }) => {
    const payload = extractUndoPayload<GrantUndoPayload>(logEntry)
    const before = payload?.before ?? null
    const after = payload?.after ?? null
    if (!before) return
    const tenantId = await requireTenantId(ctx)
    if (before.tenantId !== tenantId) await grantNotFound()
    const em = forkEm(ctx)
    let target: AccessScopeGrant | null = null
    await withGrantLock(em, tenantId, 'access_scopes.grants.update.undo', async () => {
      await assertKnownRestrictionDimensions(em, tenantId, before.restrictions)
      target = await findLiveGrant(em, before.id, tenantId)
      if (!target || (after?.updatedAt && target.updatedAt.toISOString() !== after.updatedAt)) {
        const { translate } = await resolveTranslations()
        throw new CrudHttpError(409, {
          error: translate('access_scopes.errors.grantUndoConflict', 'This grant was deleted or modified and cannot be undone.'),
          code: 'ACCESS_SCOPE_REPLAY_CONFLICT',
        })
      }
      await authorizeReplayOfLog(ctx, logEntry, 'undo', 'update', em)
    }, () => {
      if (target) applySnapshot(target, before)
    })
    const grant = target as AccessScopeGrant | null
    if (!grant) return
    await emitGrantSideEffects(ctx, 'updated', grant, true)
    await invalidateForSubject(ctx, resolveSubjectForInvalidation(before))
  },
}

const deleteGrantCommand: CommandHandler<GrantDeleteInput, { id: string }> = {
  id: 'access_scopes.grants.delete',
  replayAuthorization: { features: GRANTS_MANAGE_FEATURES, resolveScope: resolveGrantReplayScope },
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
    let target: AccessScopeGrant | null = null
    await withGrantLock(em, tenantId, 'access_scopes.grants.delete', async () => {
      target = await findLiveGrant(em, id, tenantId)
      if (!target) return grantNotFound()
      const before = snapshotGrant(target)
      const subject = await loadGrantSubject(
        em,
        tenantId,
        target.subjectKind,
        target.subjectId,
        target.roleId ?? null,
        { allowOrphaned: true },
      )
      await authorizeGrantChange(ctx, em, subject, await buildChangeShapesForTransition(em, subject, before, null), {
        before,
        next: null,
      })
    }, () => {
      if (target) target.deletedAt = new Date()
    })
    const grant = target as AccessScopeGrant | null
    if (!grant) return grantNotFound()
    await emitGrantSideEffects(ctx, 'deleted', grant)
    await invalidateForSubject(ctx, resolveSubjectForInvalidation(snapshotGrant(grant)))
    return { id: grant.id }
  },
  buildLog: async ({ snapshots }) => {
    const before = (snapshots.before as AccessScopeGrantSnapshot | undefined) ?? null
    return buildGrantLog('access_scopes.audit.grants.delete', 'Delete access scope grant', before, null)()
  },
  authorizeReplay: async ({ operation, ctx, logEntry }) => authorizeReplayOfLog(ctx, logEntry, operation, 'delete'),
  undo: async ({ ctx, logEntry }) => {
    const before = extractUndoPayload<GrantUndoPayload>(logEntry)?.before ?? null
    if (!before) return
    const tenantId = await requireTenantId(ctx)
    if (before.tenantId !== tenantId) await grantNotFound()
    const em = forkEm(ctx)
    let target: AccessScopeGrant | null = null
    await withGrantLock(em, tenantId, 'access_scopes.grants.delete.undo', async () => {
      await assertKnownRestrictionDimensions(em, tenantId, before.restrictions)
      target = await findOneWithDecryption(em, AccessScopeGrant, { id: before.id, tenantId }, {}, { tenantId, organizationId: null })
      if (!target) return
      if (target.deletedAt === null) {
        const { translate } = await resolveTranslations()
        throw new CrudHttpError(409, {
          error: translate('access_scopes.errors.grantUndoConflict', 'This grant is already active and cannot be restored.'),
          code: 'ACCESS_SCOPE_REPLAY_CONFLICT',
        })
      }
      await authorizeReplayOfLog(ctx, logEntry, 'undo', 'delete', em)
    }, () => {
      if (!target) return
      applySnapshot(target, before)
      target.deletedAt = null
    })
    const grant = target as AccessScopeGrant | null
    if (!grant) return
    await emitGrantSideEffects(ctx, 'created', grant, true)
    await invalidateForSubject(ctx, resolveSubjectForInvalidation(before))
  },
}

registerCommand(createGrantCommand)
registerCommand(updateGrantCommand)
registerCommand(deleteGrantCommand)

export { createGrantCommand, updateGrantCommand, deleteGrantCommand }
