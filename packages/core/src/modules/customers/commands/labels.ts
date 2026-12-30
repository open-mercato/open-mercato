import { registerCommand } from '@open-mercato/shared/lib/commands'
import type {
  CommandHandler,
  CommandReplayAuthorizationArgs,
  CommandRuntimeContext,
  CommandUndoLogEntry,
  ReplayRbacService,
} from '@open-mercato/shared/lib/commands'
import type { CrudEventsConfig } from '@open-mercato/shared/lib/crud/types'
import { emitCrudSideEffects, emitCrudUndoSideEffects } from '@open-mercato/shared/lib/commands/helpers'
import { CrudHttpError, forbidden, notFound } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import {
  CustomerEntity,
  CustomerLabel,
  CustomerLabelAssignment,
} from '../data/entities'
import {
  labelAssignCommandSchema,
  labelCreateCommandSchema,
  labelUnassignCommandSchema,
  type LabelAssignCommandInput,
  type LabelCreateCommandInput,
  type LabelUnassignCommandInput,
} from '../data/validators'
import {
  ensureOrganizationBelongsToTenant,
  ensureOrganizationScope,
  ensureTenantScope,
  extractUndoPayload,
  resolveParentResourceKind,
} from './shared'
import { makeCreateRedo, resolveRedoSnapshot } from '@open-mercato/shared/lib/commands/redo'

type LabelAssignmentSnapshot = {
  id: string
  labelId: string
  entityId: string
  userId: string
  tenantId: string
  organizationId: string
  createdAt: string
  entityKind: 'person' | 'company' | null
}

type LabelAssignmentUndoPayload = {
  before?: LabelAssignmentSnapshot | null
  after?: LabelAssignmentSnapshot | null
}

type LabelSnapshot = {
  id: string
  slug: string
  label: string
  userId: string
  tenantId: string
  organizationId: string
  createdAt: string
}

type LabelUndoPayload = {
  before?: LabelSnapshot | null
  after?: LabelSnapshot | null
}

const labelAssignmentCrudEvents: CrudEventsConfig = {
  module: 'customers',
  entity: 'label_assignment',
  persistent: true,
  buildPayload: (ctx) => ({
    id: ctx.identifiers.id,
    organizationId: ctx.identifiers.organizationId,
    tenantId: ctx.identifiers.tenantId,
    ...(ctx.syncOrigin ? { syncOrigin: ctx.syncOrigin } : {}),
  }),
}

const labelCrudEvents: CrudEventsConfig = {
  module: 'customers',
  entity: 'label',
  persistent: true,
  buildPayload: (ctx) => ({
    id: ctx.identifiers.id,
    organizationId: ctx.identifiers.organizationId,
    tenantId: ctx.identifiers.tenantId,
    ...(ctx.syncOrigin ? { syncOrigin: ctx.syncOrigin } : {}),
  }),
}

function getLabelIdentifiers(label: CustomerLabel) {
  return {
    id: label.id,
    organizationId: label.organizationId,
    tenantId: label.tenantId,
  }
}

function toLabelSnapshot(label: CustomerLabel): LabelSnapshot {
  return {
    id: label.id,
    slug: label.slug,
    label: label.label,
    userId: label.userId,
    tenantId: label.tenantId,
    organizationId: label.organizationId,
    createdAt: label.createdAt.toISOString(),
  }
}

function resolveActorUserId(ctx: { auth: { sub?: string | null; userId?: string | null; keyId?: string | null; isApiKey?: boolean } | null }): string | null {
  const auth = ctx.auth
  if (!auth) return null
  if (typeof auth.sub === 'string' && auth.sub.trim().length > 0) return auth.sub
  if (typeof auth.userId === 'string' && auth.userId.trim().length > 0) return auth.userId
  if (typeof auth.keyId === 'string' && auth.keyId.trim().length > 0) return auth.keyId
  return null
}

async function resolveEntityKind(
  em: EntityManager,
  entityId: string,
  tenantId: string,
  organizationId: string,
): Promise<'person' | 'company' | null> {
  const entity = await findOneWithDecryption(
    em,
    CustomerEntity,
    { id: entityId, tenantId, organizationId, deletedAt: null },
    undefined,
    { tenantId, organizationId },
  )
  if (!entity) return null
  return entity.kind === 'person' || entity.kind === 'company' ? entity.kind : null
}

function getAssignmentIdentifiers(assignment: CustomerLabelAssignment) {
  return {
    id: assignment.id,
    organizationId: assignment.organizationId,
    tenantId: assignment.tenantId,
  }
}

const LABEL_ASSIGNMENT_REPLAY_BASE_FEATURES = [
  ['customers.companies.manage'],
  ['customers.people.manage'],
] as const

function asPlainRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function readNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function readRedoInputRecord(
  logEntry: CommandUndoLogEntry | null | undefined,
  explicitInput?: unknown,
): Record<string, unknown> | null {
  const direct = asPlainRecord(explicitInput)
  if (direct && Object.keys(direct).length > 0) return direct
  const payload = asPlainRecord(logEntry?.commandPayload)
  if (!payload) return null
  const redoInput = asPlainRecord(payload.__redoInput)
  if (redoInput) return redoInput
  if ('undo' in payload || 'value' in payload) return null
  return payload
}

function resolveReplayEm(ctx: CommandRuntimeContext, explicitEm?: unknown): EntityManager {
  if (explicitEm && typeof explicitEm === 'object') {
    return explicitEm as EntityManager
  }
  if (ctx.transactionalEm) return ctx.transactionalEm
  const baseEm = ctx.container.resolve('em') as EntityManager
  return typeof baseEm.fork === 'function' ? baseEm.fork() : baseEm
}

async function hasLiveLabelReplayFeatures(
  ctx: CommandRuntimeContext,
  em: EntityManager,
  required: string[],
  scope: { tenantId: string; organizationId: string },
): Promise<boolean> {
  if (ctx.systemActor === true && !ctx.auth) return true
  const userId = readNonEmptyString(ctx.auth?.sub)
  if (!userId) return false
  let rbac: ReplayRbacService | null = null
  try {
    rbac = (ctx.container.resolve('rbacService') as ReplayRbacService | undefined) ?? null
  } catch {
    rbac = null
  }
  if (!rbac) return false
  if (typeof rbac.userHasAllFeaturesWithEntityManager === 'function') {
    return rbac.userHasAllFeaturesWithEntityManager(em, userId, required, scope)
  }
  if (typeof rbac.userHasAllFeatures === 'function') {
    return rbac.userHasAllFeatures(userId, required, scope)
  }
  return false
}

function resolveReplayLabelActorUserId(ctx: { auth: { sub?: string | null; userId?: string | null; isApiKey?: boolean } | null }): string | null {
  const auth = ctx.auth
  if (!auth) return null
  const apiUserId = readNonEmptyString(auth.userId)
  if (apiUserId) return apiUserId
  if (auth.isApiKey) return null
  return readNonEmptyString(auth.sub)
}

async function evaluateLabelCreateReplayAccess(params: {
  operation: 'undo' | 'redo'
  ctx: CommandRuntimeContext
  logEntry: CommandUndoLogEntry
  em: EntityManager
  input?: unknown
}): Promise<boolean> {
  const { operation, ctx, logEntry, em, input } = params
  if (ctx.systemActor === true && !ctx.auth) return true
  const actorUserId = resolveReplayLabelActorUserId(ctx)
  if (!actorUserId) return false

  const payload = extractUndoPayload<LabelUndoPayload>(logEntry)
  const after = (payload?.after ?? (logEntry.snapshotAfter as LabelSnapshot | null | undefined)) ?? null
  const redoInput = operation === 'redo' ? readRedoInputRecord(logEntry, input) : null

  const tenantId =
    readNonEmptyString(after?.tenantId) ??
    readNonEmptyString(redoInput?.tenantId) ??
    readNonEmptyString(logEntry.tenantId) ??
    readNonEmptyString(ctx.auth?.tenantId)
  const organizationId =
    readNonEmptyString(after?.organizationId) ??
    readNonEmptyString(redoInput?.organizationId) ??
    readNonEmptyString(logEntry.organizationId)

  if (!tenantId || !organizationId) return false
  try {
    ensureTenantScope(ctx, tenantId)
    ensureOrganizationScope(ctx, organizationId)
  } catch {
    return false
  }
  if (!(await hasLiveLabelReplayFeatures(ctx, em, ['customers.people.manage'], { tenantId, organizationId }))) {
    return false
  }

  const labelId = readNonEmptyString(after?.id) ?? readNonEmptyString(logEntry.resourceId)
  const liveLabel = labelId
    ? await findOneWithDecryption(
        em,
        CustomerLabel,
        { id: labelId, tenantId, organizationId },
        undefined,
        { tenantId, organizationId },
      )
    : null

  const ownerUserIds: string[] = []
  if (liveLabel) {
    const owner = readNonEmptyString(liveLabel.userId)
    if (!owner) return false
    ownerUserIds.push(owner)
  }
  if (after) {
    const owner = readNonEmptyString(after.userId)
    if (!owner) return false
    ownerUserIds.push(owner)
  }
  if (redoInput && 'userId' in redoInput && redoInput.userId !== undefined && redoInput.userId !== null) {
    const owner = readNonEmptyString(redoInput.userId)
    if (!owner) return false
    ownerUserIds.push(owner)
  }

  if (ownerUserIds.length === 0) return false
  return ownerUserIds.every((owner) => owner === actorUserId)
}


async function authorizeLabelCreateReplay({
  operation,
  input,
  ctx,
  logEntry,
}: CommandReplayAuthorizationArgs<unknown>): Promise<void> {
  const allowed = await evaluateLabelCreateReplayAccess({
    operation,
    ctx,
    logEntry,
    em: resolveReplayEm(ctx),
    input,
  })
  if (!allowed) {
    const { translate } = await resolveTranslations()
    throw forbidden(translate('customers.errors.access_denied', 'Access denied'))
  }
}

async function evaluateLabelAssignmentReplayAccess(params: {
  operation: 'undo' | 'redo'
  ctx: CommandRuntimeContext
  logEntry: CommandUndoLogEntry
  em: EntityManager
  input?: unknown
}): Promise<boolean> {
  const { operation, ctx, logEntry, em, input } = params
  if (ctx.systemActor === true && !ctx.auth) return true
  const actorUserId = resolveReplayLabelActorUserId(ctx)
  if (!actorUserId || !readNonEmptyString(ctx.auth?.sub)) return false

  const payload = extractUndoPayload<LabelAssignmentUndoPayload>(logEntry)
  const before = (payload?.before ?? (logEntry.snapshotBefore as LabelAssignmentSnapshot | null | undefined)) ?? null
  const after = (payload?.after ?? (logEntry.snapshotAfter as LabelAssignmentSnapshot | null | undefined)) ?? null
  const snapshot = after ?? before
  const redoInput = operation === 'redo' ? readRedoInputRecord(logEntry, input) : null

  const tenantId =
    readNonEmptyString(snapshot?.tenantId) ??
    readNonEmptyString(redoInput?.tenantId) ??
    readNonEmptyString(logEntry.tenantId) ??
    readNonEmptyString(ctx.auth?.tenantId)
  const organizationId =
    readNonEmptyString(snapshot?.organizationId) ??
    readNonEmptyString(redoInput?.organizationId) ??
    readNonEmptyString(logEntry.organizationId)

  if (!tenantId || !organizationId) return false
  if (
    before &&
    after &&
    (before.tenantId !== after.tenantId || before.organizationId !== after.organizationId)
  ) {
    return false
  }
  if (operation === 'redo' && redoInput) {
    const redoTenantId = readNonEmptyString(redoInput.tenantId)
    const redoOrganizationId = readNonEmptyString(redoInput.organizationId)
    if (redoTenantId && redoTenantId !== tenantId) return false
    if (redoOrganizationId && redoOrganizationId !== organizationId) return false
  }
  try {
    ensureTenantScope(ctx, tenantId)
    ensureOrganizationScope(ctx, organizationId)
  } catch {
    return false
  }

  const assignmentId = readNonEmptyString(snapshot?.id) ?? readNonEmptyString(logEntry.resourceId)
  const liveAssignment = assignmentId
    ? await findOneWithDecryption(
        em,
        CustomerLabelAssignment,
        { id: assignmentId, tenantId, organizationId },
        { populate: ['label', 'entity'] },
        { tenantId, organizationId },
      )
    : null
  let liveLabelId: string | null = null
  let liveEntityId: string | null = null
  if (liveAssignment) {
    if (liveAssignment.userId !== actorUserId) return false
    liveLabelId = typeof liveAssignment.label === 'string' ? liveAssignment.label : liveAssignment.label?.id ?? null
    liveEntityId = typeof liveAssignment.entity === 'string' ? liveAssignment.entity : liveAssignment.entity?.id ?? null
  }

  const labelId =
    readNonEmptyString(snapshot?.labelId) ??
    readNonEmptyString(liveLabelId) ??
    readNonEmptyString(redoInput?.labelId)
  const entityId =
    readNonEmptyString(snapshot?.entityId) ??
    readNonEmptyString(liveEntityId) ??
    readNonEmptyString(redoInput?.entityId)

  if (operation === 'redo' && redoInput) {
    const redoEntityId = readNonEmptyString(redoInput.entityId)
    const redoLabelId = readNonEmptyString(redoInput.labelId)
    if (redoEntityId && redoEntityId !== entityId) return false
    if (redoLabelId && redoLabelId !== labelId) return false
  }

  if (snapshot?.userId && snapshot.userId !== actorUserId) return false
  if (!labelId || !entityId) return false

  const liveLabel = await findOneWithDecryption(
    em,
    CustomerLabel,
    { id: labelId, tenantId, organizationId },
    undefined,
    { tenantId, organizationId },
  )
  if (!liveLabel || liveLabel.userId !== actorUserId) return false

  const liveEntityKind = await resolveEntityKind(em, entityId, tenantId, organizationId)
  if (!liveEntityKind) return false

  const requiredFeatures = new Set<string>([
    liveEntityKind === 'company' ? 'customers.companies.manage' : 'customers.people.manage',
  ])
  if (snapshot?.entityKind === 'company' || snapshot?.entityKind === 'person') {
    requiredFeatures.add(
      snapshot.entityKind === 'company' ? 'customers.companies.manage' : 'customers.people.manage',
    )
  }

  return hasLiveLabelReplayFeatures(ctx, em, Array.from(requiredFeatures), { tenantId, organizationId })
}


async function authorizeLabelAssignmentReplay({
  operation,
  input,
  ctx,
  logEntry,
}: CommandReplayAuthorizationArgs<unknown>): Promise<void> {
  const allowed = await evaluateLabelAssignmentReplayAccess({
    operation,
    ctx,
    logEntry,
    em: resolveReplayEm(ctx),
    input,
  })
  if (!allowed) {
    const { translate } = await resolveTranslations()
    throw forbidden(translate('customers.errors.access_denied', 'Access denied'))
  }
}

const createLabelCommand: CommandHandler<LabelCreateCommandInput, { labelId: string; slug: string; label: string }> = {
  id: 'customers.labels.create',
  replayAuthorization: {
    features: ['customers.people.manage'],
  },
  authorizeReplay: authorizeLabelCreateReplay,
  async execute(rawInput, ctx) {
    const parsed = labelCreateCommandSchema.parse(rawInput)
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)

    const em = (ctx.container.resolve('em') as EntityManager).fork()
    await ensureOrganizationBelongsToTenant(em, parsed)
    const duplicate = await findOneWithDecryption(
      em,
      CustomerLabel,
      {
        tenantId: parsed.tenantId,
        organizationId: parsed.organizationId,
        userId: parsed.userId,
        slug: parsed.slug,
      },
      undefined,
      { tenantId: parsed.tenantId, organizationId: parsed.organizationId },
    )
    if (duplicate) {
      const { translate } = await resolveTranslations()
      throw new CrudHttpError(409, {
        error: translate('customers.errors.label_duplicate', 'A label with this slug already exists'),
      })
    }

    const label = em.create(CustomerLabel, {
      tenantId: parsed.tenantId,
      organizationId: parsed.organizationId,
      userId: parsed.userId,
      slug: parsed.slug,
      label: parsed.label.trim(),
    })
    em.persist(label)
    await em.flush()

    const dataEngine = ctx.container.resolve('dataEngine') as DataEngine
    await emitCrudSideEffects({
      dataEngine,
      action: 'created',
      entity: label,
      identifiers: getLabelIdentifiers(label),
      syncOrigin: ctx.syncOrigin,
      events: labelCrudEvents,
      indexer: { entityType: 'customers:customer_label' },
    })

    return { labelId: label.id, slug: label.slug, label: label.label }
  },
  captureAfter: async (_input, result, ctx) => {
    const em = ctx.container.resolve('em') as EntityManager
    const label = await findOneWithDecryption(
      em,
      CustomerLabel,
      { id: result.labelId },
      undefined,
      {
        tenantId: ctx.auth?.tenantId ?? null,
        organizationId: ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null,
      },
    )
    return label ? toLabelSnapshot(label) : null
  },
  buildLog: async ({ result, snapshots }) => {
    const { translate } = await resolveTranslations()
    const after = snapshots.after as LabelSnapshot | undefined
    return {
      actionLabel: translate('customers.audit.labels.create', 'Create label'),
      resourceKind: 'customers.label',
      resourceId: result.labelId,
      tenantId: after?.tenantId ?? null,
      organizationId: after?.organizationId ?? null,
      snapshotAfter: after ?? null,
      payload: {
        undo: { after: after ?? null } satisfies LabelUndoPayload,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<LabelUndoPayload>(logEntry)
    const after = payload?.after
    if (!after) return
    ensureTenantScope(ctx, after.tenantId)
    ensureOrganizationScope(ctx, after.organizationId)

    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const label = await findOneWithDecryption(
      em,
      CustomerLabel,
      { id: after.id, tenantId: after.tenantId, organizationId: after.organizationId },
      undefined,
      { tenantId: after.tenantId, organizationId: after.organizationId },
    )
    if (!label) return

    em.remove(label)
    await em.flush()

    const dataEngine = ctx.container.resolve('dataEngine') as DataEngine
    await emitCrudUndoSideEffects({
      dataEngine,
      action: 'deleted',
      entity: label,
      identifiers: getLabelIdentifiers(label),
      syncOrigin: ctx.syncOrigin,
      events: labelCrudEvents,
      indexer: { entityType: 'customers:customer_label' },
    })
  },
  redo: makeCreateRedo<CustomerLabel, LabelSnapshot, LabelCreateCommandInput, { labelId: string; slug: string; label: string }>({
    entityClass: CustomerLabel,
    findRow: ({ em, id, snapshot }) =>
      findOneWithDecryption(
        em,
        CustomerLabel,
        { id, tenantId: snapshot.tenantId, organizationId: snapshot.organizationId },
        undefined,
        { tenantId: snapshot.tenantId, organizationId: snapshot.organizationId },
      ),
    seedFromSnapshot: (snapshot) => ({
      id: snapshot.id,
      tenantId: snapshot.tenantId,
      organizationId: snapshot.organizationId,
      userId: snapshot.userId,
      slug: snapshot.slug,
      label: snapshot.label,
    }),
    buildResult: (entity) => ({ labelId: entity.id, slug: entity.slug, label: entity.label }),
    events: labelCrudEvents,
    indexer: { entityType: 'customers:customer_label' },
  }),
}

const assignLabelCommand: CommandHandler<LabelAssignCommandInput, { assignmentId: string; created: boolean; entityKind: 'person' | 'company' | null }> = {
  id: 'customers.labels.assign',
  replayAuthorization: {
    features: LABEL_ASSIGNMENT_REPLAY_BASE_FEATURES,
  },
  authorizeReplay: authorizeLabelAssignmentReplay,
  async execute(rawInput, ctx) {
    const parsed = labelAssignCommandSchema.parse(rawInput)
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)

    const actorUserId = resolveActorUserId(ctx)
    if (!actorUserId) {
      throw new CrudHttpError(401, { error: 'Unauthorized' })
    }

    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const label = await findOneWithDecryption(
      em,
      CustomerLabel,
      {
        id: parsed.labelId,
        tenantId: parsed.tenantId,
        organizationId: parsed.organizationId,
        userId: actorUserId,
      },
      undefined,
      { tenantId: parsed.tenantId, organizationId: parsed.organizationId },
    )
    if (!label) {
      throw notFound('Label not found')
    }

    const entity = await findOneWithDecryption(
      em,
      CustomerEntity,
      { id: parsed.entityId, tenantId: parsed.tenantId, organizationId: parsed.organizationId, deletedAt: null },
      undefined,
      { tenantId: parsed.tenantId, organizationId: parsed.organizationId },
    )
    if (!entity) {
      throw notFound('Entity not found')
    }

    const existing = await findOneWithDecryption(
      em,
      CustomerLabelAssignment,
      {
        tenantId: parsed.tenantId,
        organizationId: parsed.organizationId,
        userId: actorUserId,
        label,
        entity,
      } as FilterQuery<CustomerLabelAssignment>,
      undefined,
      { tenantId: parsed.tenantId, organizationId: parsed.organizationId },
    )
    if (existing) {
      return {
        assignmentId: existing.id,
        created: false,
        entityKind: entity.kind === 'person' || entity.kind === 'company' ? entity.kind : null,
      }
    }

    const assignment = em.create(CustomerLabelAssignment, {
      tenantId: parsed.tenantId,
      organizationId: parsed.organizationId,
      userId: actorUserId,
      label,
      entity,
    })
    em.persist(assignment)
    await em.flush()

    const dataEngine = ctx.container.resolve('dataEngine') as DataEngine
    await emitCrudSideEffects({
      dataEngine,
      action: 'created',
      entity: assignment,
      identifiers: getAssignmentIdentifiers(assignment),
      syncOrigin: ctx.syncOrigin,
      events: labelAssignmentCrudEvents,
      indexer: { entityType: 'customers:customer_label_assignment' },
    })

    return {
      assignmentId: assignment.id,
      created: true,
      entityKind: entity.kind === 'person' || entity.kind === 'company' ? entity.kind : null,
    }
  },
  captureAfter: async (_input, result, ctx) => {
    if (!result.created) return null
    const em = ctx.container.resolve('em') as EntityManager
    const assignment = await findOneWithDecryption(
      em,
      CustomerLabelAssignment,
      { id: result.assignmentId },
      { populate: ['label', 'entity'] },
      {
        tenantId: ctx.auth?.tenantId ?? null,
        organizationId: ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null,
      },
    )
    if (!assignment) return null
    const labelId = typeof assignment.label === 'string' ? assignment.label : assignment.label.id
    const entityId = typeof assignment.entity === 'string' ? assignment.entity : assignment.entity.id
    return {
      id: assignment.id,
      labelId,
      entityId,
      userId: assignment.userId,
      tenantId: assignment.tenantId,
      organizationId: assignment.organizationId,
      createdAt: assignment.createdAt.toISOString(),
      entityKind: result.entityKind,
    } satisfies LabelAssignmentSnapshot
  },
  buildLog: async ({ result, snapshots }) => {
    if (!result.created) {
      return { skipLog: true }
    }
    const { translate } = await resolveTranslations()
    const after = snapshots.after as LabelAssignmentSnapshot | undefined
    return {
      actionLabel: translate('customers.audit.labels.assign', 'Assign label'),
      resourceKind: 'customers.labelAssignment',
      resourceId: result.assignmentId,
      parentResourceKind: resolveParentResourceKind(after?.entityKind),
      parentResourceId: after?.entityId ?? null,
      tenantId: after?.tenantId ?? null,
      organizationId: after?.organizationId ?? null,
      snapshotAfter: after ?? null,
      payload: {
        undo: {
          after: after ?? null,
        } satisfies LabelAssignmentUndoPayload,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<LabelAssignmentUndoPayload>(logEntry)
    const after = payload?.after
    if (!after) return
    ensureTenantScope(ctx, after.tenantId)
    ensureOrganizationScope(ctx, after.organizationId)

    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const assignment = await findOneWithDecryption(
      em,
      CustomerLabelAssignment,
      { id: after.id, tenantId: after.tenantId, organizationId: after.organizationId },
      undefined,
      { tenantId: after.tenantId, organizationId: after.organizationId },
    )
    if (!assignment) return

    em.remove(assignment)
    await em.flush()

    const dataEngine = ctx.container.resolve('dataEngine') as DataEngine
    await emitCrudUndoSideEffects({
      dataEngine,
      action: 'deleted',
      entity: assignment,
      identifiers: getAssignmentIdentifiers(assignment),
      syncOrigin: ctx.syncOrigin,
      events: labelAssignmentCrudEvents,
      indexer: { entityType: 'customers:customer_label_assignment' },
    })
  },
  redo: async ({ logEntry, ctx }) => {
    const after = resolveRedoSnapshot<LabelAssignmentSnapshot>(logEntry)
    if (!after) {
      throw new CrudHttpError(400, { error: '[internal] redo snapshot unavailable for label assign' })
    }
    ensureTenantScope(ctx, after.tenantId)
    ensureOrganizationScope(ctx, after.organizationId)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const label = await findOneWithDecryption(
      em,
      CustomerLabel,
      { id: after.labelId, tenantId: after.tenantId, organizationId: after.organizationId },
      undefined,
      { tenantId: after.tenantId, organizationId: after.organizationId },
    )
    if (!label) {
      throw notFound('Label not found')
    }
    const entity = await findOneWithDecryption(
      em,
      CustomerEntity,
      { id: after.entityId, tenantId: after.tenantId, organizationId: after.organizationId, deletedAt: null },
      undefined,
      { tenantId: after.tenantId, organizationId: after.organizationId },
    )
    if (!entity) {
      throw notFound('Entity not found')
    }

    let assignment = await findOneWithDecryption(
      em,
      CustomerLabelAssignment,
      {
        tenantId: after.tenantId,
        organizationId: after.organizationId,
        userId: after.userId,
        label,
        entity,
      } as FilterQuery<CustomerLabelAssignment>,
      undefined,
      { tenantId: after.tenantId, organizationId: after.organizationId },
    )
    if (!assignment) {
      assignment = em.create(CustomerLabelAssignment, {
        id: after.id,
        tenantId: after.tenantId,
        organizationId: after.organizationId,
        userId: after.userId,
        label,
        entity,
      })
      em.persist(assignment)
      await em.flush()
    }

    const dataEngine = ctx.container.resolve('dataEngine') as DataEngine
    await emitCrudSideEffects({
      dataEngine,
      action: 'created',
      entity: assignment,
      identifiers: getAssignmentIdentifiers(assignment),
      syncOrigin: ctx.syncOrigin,
      events: labelAssignmentCrudEvents,
      indexer: { entityType: 'customers:customer_label_assignment' },
    })

    return {
      assignmentId: assignment.id,
      created: true,
      entityKind: after.entityKind,
    }
  },
}

const unassignLabelCommand: CommandHandler<LabelUnassignCommandInput, { assignmentId: string | null; entityKind: 'person' | 'company' | null }> = {
  id: 'customers.labels.unassign',
  replayAuthorization: {
    features: LABEL_ASSIGNMENT_REPLAY_BASE_FEATURES,
  },
  authorizeReplay: authorizeLabelAssignmentReplay,
  async prepare(rawInput, ctx) {
    const parsed = labelUnassignCommandSchema.parse(rawInput)
    const em = ctx.container.resolve('em') as EntityManager
    const actorUserId = resolveActorUserId(ctx)
    if (!actorUserId) return {}

    const label = await findOneWithDecryption(
      em,
      CustomerLabel,
      { id: parsed.labelId, tenantId: parsed.tenantId, organizationId: parsed.organizationId, userId: actorUserId },
      undefined,
      { tenantId: parsed.tenantId, organizationId: parsed.organizationId },
    )
    const entity = await findOneWithDecryption(
      em,
      CustomerEntity,
      { id: parsed.entityId, tenantId: parsed.tenantId, organizationId: parsed.organizationId, deletedAt: null },
      undefined,
      { tenantId: parsed.tenantId, organizationId: parsed.organizationId },
    )
    if (!label || !entity) return {}

    const existing = await findOneWithDecryption(
      em,
      CustomerLabelAssignment,
      {
        tenantId: parsed.tenantId,
        organizationId: parsed.organizationId,
        userId: actorUserId,
        label,
        entity,
      } as FilterQuery<CustomerLabelAssignment>,
      undefined,
      { tenantId: parsed.tenantId, organizationId: parsed.organizationId },
    )
    if (!existing) return {}

    const entityKind = entity.kind === 'person' || entity.kind === 'company' ? entity.kind : null
    const snapshot: LabelAssignmentSnapshot = {
      id: existing.id,
      labelId: parsed.labelId,
      entityId: parsed.entityId,
      userId: existing.userId,
      tenantId: existing.tenantId,
      organizationId: existing.organizationId,
      createdAt: existing.createdAt.toISOString(),
      entityKind,
    }
    return { before: snapshot }
  },
  async execute(rawInput, ctx) {
    const parsed = labelUnassignCommandSchema.parse(rawInput)
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)

    const actorUserId = resolveActorUserId(ctx)
    if (!actorUserId) {
      throw new CrudHttpError(401, { error: 'Unauthorized' })
    }

    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const label = await findOneWithDecryption(
      em,
      CustomerLabel,
      { id: parsed.labelId, tenantId: parsed.tenantId, organizationId: parsed.organizationId, userId: actorUserId },
      undefined,
      { tenantId: parsed.tenantId, organizationId: parsed.organizationId },
    )
    if (!label) {
      throw notFound('Label not found')
    }

    const entity = await findOneWithDecryption(
      em,
      CustomerEntity,
      { id: parsed.entityId, tenantId: parsed.tenantId, organizationId: parsed.organizationId, deletedAt: null },
      undefined,
      { tenantId: parsed.tenantId, organizationId: parsed.organizationId },
    )
    if (!entity) {
      throw notFound('Entity not found')
    }

    const existing = await findOneWithDecryption(
      em,
      CustomerLabelAssignment,
      {
        tenantId: parsed.tenantId,
        organizationId: parsed.organizationId,
        userId: actorUserId,
        label,
        entity,
      } as FilterQuery<CustomerLabelAssignment>,
      undefined,
      { tenantId: parsed.tenantId, organizationId: parsed.organizationId },
    )

    const entityKind = entity.kind === 'person' || entity.kind === 'company' ? entity.kind : null

    if (!existing) {
      return { assignmentId: null, entityKind }
    }

    const removedId = existing.id
    em.remove(existing)
    await em.flush()

    const dataEngine = ctx.container.resolve('dataEngine') as DataEngine
    await emitCrudSideEffects({
      dataEngine,
      action: 'deleted',
      entity: existing,
      identifiers: getAssignmentIdentifiers(existing),
      syncOrigin: ctx.syncOrigin,
      events: labelAssignmentCrudEvents,
      indexer: { entityType: 'customers:customer_label_assignment' },
    })

    return { assignmentId: removedId, entityKind }
  },
  buildLog: async ({ result, snapshots }) => {
    if (!result.assignmentId) {
      return { skipLog: true }
    }
    const { translate } = await resolveTranslations()
    const before = snapshots.before as LabelAssignmentSnapshot | undefined
    return {
      actionLabel: translate('customers.audit.labels.unassign', 'Unassign label'),
      resourceKind: 'customers.labelAssignment',
      resourceId: result.assignmentId,
      parentResourceKind: resolveParentResourceKind(before?.entityKind ?? result.entityKind),
      parentResourceId: before?.entityId ?? null,
      tenantId: before?.tenantId ?? null,
      organizationId: before?.organizationId ?? null,
      snapshotBefore: before ?? null,
      payload: {
        undo: {
          before: before ?? null,
        } satisfies LabelAssignmentUndoPayload,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<LabelAssignmentUndoPayload>(logEntry)
    const before = payload?.before
    if (!before) return
    ensureTenantScope(ctx, before.tenantId)
    ensureOrganizationScope(ctx, before.organizationId)

    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const label = await findOneWithDecryption(
      em,
      CustomerLabel,
      { id: before.labelId, tenantId: before.tenantId, organizationId: before.organizationId },
      undefined,
      { tenantId: before.tenantId, organizationId: before.organizationId },
    )
    if (!label) return

    const entity = await findOneWithDecryption(
      em,
      CustomerEntity,
      { id: before.entityId, tenantId: before.tenantId, organizationId: before.organizationId, deletedAt: null },
      undefined,
      { tenantId: before.tenantId, organizationId: before.organizationId },
    )
    if (!entity) return

    const existing = await findOneWithDecryption(
      em,
      CustomerLabelAssignment,
      {
        tenantId: before.tenantId,
        organizationId: before.organizationId,
        userId: before.userId,
        label,
        entity,
      } as FilterQuery<CustomerLabelAssignment>,
      undefined,
      { tenantId: before.tenantId, organizationId: before.organizationId },
    )
    if (existing) return

    const restored = em.create(CustomerLabelAssignment, {
      id: before.id,
      tenantId: before.tenantId,
      organizationId: before.organizationId,
      userId: before.userId,
      label,
      entity,
    })
    em.persist(restored)
    await em.flush()

    const dataEngine = ctx.container.resolve('dataEngine') as DataEngine
    await emitCrudUndoSideEffects({
      dataEngine,
      action: 'created',
      entity: restored,
      identifiers: getAssignmentIdentifiers(restored),
      syncOrigin: ctx.syncOrigin,
      events: labelAssignmentCrudEvents,
      indexer: { entityType: 'customers:customer_label_assignment' },
    })
  },
}

registerCommand(createLabelCommand)
registerCommand(assignLabelCommand)
registerCommand(unassignLabelCommand)
