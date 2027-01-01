import { randomUUID } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import {
  extractUndoPayload, registerCommand, type CommandHandler, type CommandLogMetadata,
  type CommandRuntimeContext, type CommandUndoLogEntry,
} from '@open-mercato/shared/lib/commands'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import { assertOptimisticLock } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { getUniqueViolationConstraint } from '@open-mercato/shared/lib/db/pg-errors'
import { isEncryptedPayloadShape } from '@open-mercato/shared/lib/encryption/aes'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { CustomerContactPoint, type CustomerEntity, type CustomerEntityKind } from '../data/entities'
import {
  contactPointCreateSchema, contactPointDeleteSchema, contactPointReconcileSchema, contactPointUpdateSchema,
  type ContactPointCreateInput, type ContactPointDeleteInput, type ContactPointUpdateInput,
} from '../data/validators'
import { assertContactPointOrganizationScope, authorizeContactPointParent } from '../lib/contactPoints/access'
import { contactPointGuards } from '../lib/contactPoints/cascadeGuards'
import { buildContactPointIdentity, contactPointIdentityKey, trimContactValue, type ContactPointIdentity } from '../lib/contactPoints/canonical'
import {
  CONTACT_POINT_KINDS, CONTACT_POINT_RECONCILE_RESOURCE_KIND, CONTACT_POINT_RESOURCE_KIND, type ContactPointKind,
} from '../lib/contactPoints/constants'
import {
  contactPointDuplicate, contactPointInvalidValue, contactPointLimit, contactPointNotFound,
  contactPointPrimaryInvariant, contactPointReconciliationRequired, contactPointReplayConflict,
  contactPointVersionConflict, reportContactPointPrimaryInvariant,
} from '../lib/contactPoints/errors'
import { emitContactPointEvents } from '../lib/contactPoints/events'
import { loadLockedContactPointParent, lockContactPointParent, resolveTrustedTenantId } from '../lib/contactPoints/lock'
import { exceedsNonPrimaryLimit, planContactPointMutation } from '../lib/contactPoints/plan'
import { readProjection, setProjection } from '../lib/contactPoints/projection'
import {
  assertContactPointsReadable, assertContactProjectionReadable, isKindReconciled, loadLiveContactPoints, loadContactPointSnapshotsForWrite, materializeContactProjection,
} from '../lib/contactPoints/reconcile'
import { applyTombstoneRetention } from '../lib/contactPoints/retention'
import { serializeChangedPoint, serializeContactPointItem } from '../lib/contactPoints/serialize'
import {
  buildContactPointLogSnapshots, contentEqualsSnapshot, restoreContactPoint, snapshotContactPoint,
} from '../lib/contactPoints/snapshots'
import { assertContactPointType, resolveTypeEntries } from '../lib/contactPoints/typeOptions'
import type {
  ChangedPoint, ContactPointItem, ContactPointPlan, ContactPointReconcileResult, ContactPointRowChange,
  ContactPointSnapshot, ReconciliationPlan,
} from '../lib/contactPoints/types'
import { advanceParentVersion, nextVersion } from '../lib/contactPoints/versions'
import { emitParentVersionSideEffects } from './customerEntitySideEffects'

type Scope = { tenantId: string; organizationId: string }
type Mutation =
  | { op: 'create'; input: ContactPointCreateInput }
  | { op: 'update'; input: ContactPointUpdateInput }
  | { op: 'delete'; input: ContactPointDeleteInput }

type MutationResponse = {
  changedPoints: ChangedPoint[]
  entityUpdatedAt: string
  projectionChanged: ContactPointKind[]
} & ({ item: ContactPointItem } | { id: string; deletedAt: string; updatedAt: string })

type UndoData = {
  rows: ContactPointRowChange[]
  projection: ContactPointPlan['projection']
}
type LogData = Scope & UndoData & {
  parentKind: CustomerEntityKind
  entityId: string
  resourceId: string
  advanced: boolean
  reconciliationPlan?: ReconciliationPlan
  unchanged?: boolean
}

const logData = Symbol('contact point command log')
type Logged<Result> = Result & { [logData]: LogData }

function scopeOf(parent: CustomerEntity): Scope {
  return { tenantId: parent.tenantId, organizationId: parent.organizationId }
}

function parentResourceKind(kind: CustomerEntityKind) {
  return kind === 'person' ? 'customers.person' : 'customers.company'
}

async function transaction<Result>(em: EntityManager, run: () => Promise<Result>): Promise<Result> {
  let result!: Result
  try {
    await withAtomicFlush(em, [async () => { result = await run() }], { transaction: true })
  } catch (error) {
    if (getUniqueViolationConstraint(error) !== 'customer_contact_points_primary_uniq') throw error
    reportContactPointPrimaryInvariant(error, {})
    throw await contactPointPrimaryInvariant()
  }
  return result
}

async function trustedTenant(ctx: CommandRuntimeContext) {
  const tenantId = resolveTrustedTenantId(ctx)
  if (!tenantId) throw await contactPointNotFound()
  return tenantId
}

async function authorizeLockedParent(
  em: EntityManager, ctx: CommandRuntimeContext, parentId: string, scope: Scope, bind?: () => Promise<unknown>,
) {
  try {
    await assertContactPointOrganizationScope(ctx, scope)
  } catch (error) {
    await bind?.()
    throw error
  }
  const lock = { parentId, tenantId: scope.tenantId, organizationId: scope.organizationId }
  const locked = await lockContactPointParent(em, lock)
  if (!locked || locked.organizationId !== scope.organizationId) {
    await bind?.()
    throw await contactPointNotFound()
  }
  await authorizeContactPointParent(em, locked, ctx)
  return { lock, parentKind: locked.kind }
}

async function scopedParent(
  em: EntityManager, ctx: CommandRuntimeContext, parentId: string, scope: Scope, bind?: () => Promise<unknown>,
) {
  const { lock } = await authorizeLockedParent(em, ctx, parentId, scope, bind)
  const parent = await loadLockedContactPointParent(em, lock)
  if (!parent) throw await contactPointNotFound()
  return parent
}

async function findPrimary(em: EntityManager, parent: CustomerEntity, kind: ContactPointKind) {
  const scope = scopeOf(parent)
  return findOneWithDecryption(em, CustomerContactPoint, {
    ...scope, entity: parent.id, kind, isPrimary: true, deletedAt: null,
  }, { fields: ['id', 'tenantId', 'organizationId', 'entity', 'kind', 'value', 'normalizedValue', 'normalizationState'], refresh: true }, scope)
}

async function requireReconciled(em: EntityManager, parent: CustomerEntity, kind: ContactPointKind) {
  await assertContactProjectionReadable(parent, kind)
  const primary = await findPrimary(em, parent, kind)
  if (primary) await assertContactPointsReadable([primary], 'identity', scopeOf(parent))
  if (!isKindReconciled(parent, kind, primary)) throw await contactPointReconciliationRequired(kind)
}

function parseMutation(op: Mutation['op'], raw: unknown): Mutation {
  if (op === 'create') return { op, input: contactPointCreateSchema.parse(raw) }
  if (op === 'update') return { op, input: contactPointUpdateSchema.parse(raw) }
  return { op, input: contactPointDeleteSchema.parse(raw) }
}

async function locateMutation(em: EntityManager, ctx: CommandRuntimeContext, mutation: Mutation) {
  const bind = () => ctx.beforeTransactionalWrite?.(em, mutation.input) ?? Promise.resolve()
  if (mutation.op === 'create') {
    const { input } = mutation
    return { parent: await scopedParent(em, ctx, input.entityId, input, bind), kind: input.kind, live: true }
  }
  const { input } = mutation
  try {
    await assertContactPointOrganizationScope(ctx, input)
  } catch (error) {
    await bind()
    throw error
  }
  const lookup = { id: input.id, tenantId: input.tenantId, organizationId: input.organizationId }
  const options = { fields: ['id', 'entity', 'kind', 'tenantId', 'organizationId', 'deletedAt'] as const, refresh: true }
  const child = await findOneWithDecryption(em, CustomerContactPoint, lookup, options, { tenantId: input.tenantId, organizationId: input.organizationId })
  if (!child) {
    await bind()
    throw await contactPointNotFound()
  }
  const { kind, organizationId } = child
  const parent = await scopedParent(em, ctx, child.entity.id, input, bind)
  if (organizationId !== parent.organizationId) {
    await bind()
    throw await contactPointNotFound()
  }
  const target = await findOneWithDecryption(em, CustomerContactPoint, {
    ...lookup, organizationId: parent.organizationId, entity: parent.id, kind,
  }, options, scopeOf(parent))
  if (target && (target.tenantId !== parent.tenantId || target.organizationId !== parent.organizationId
    || target.entity.id !== parent.id || target.kind !== kind)) throw await contactPointNotFound()
  return { parent, kind, live: !!target && !target.deletedAt }
}

async function applyMutation(em: EntityManager, ctx: CommandRuntimeContext, mutation: Mutation) {
  const { parent, kind, live } = await locateMutation(em, ctx, mutation)
  const previous = parent.updatedAt
  await requireReconciled(em, parent, kind)
  await ctx.beforeTransactionalWrite?.(em, mutation.input)
  if (!live) throw await contactPointNotFound()

  const rows = await loadLiveContactPoints(em, parent, kind)
  const primary = rows.find(row => row.isPrimary) ?? null
  const targetId = mutation.op === 'create' ? null : mutation.input.id
  let target = rows.find(row => row.id === targetId) ?? null
  if (mutation.op !== 'create' && !target) throw await contactPointNotFound()
  const value = mutation.op === 'delete' ? undefined : mutation.input.value
  const keepsLegacyValue = value !== undefined && target?.normalizationState === 'legacy_unparsed'
    && trimContactValue(value) === target.value
  const identity = value === undefined || keepsLegacyValue ? undefined : buildContactPointIdentity({ kind, value })
  if (identity === null) throw await contactPointInvalidValue()
  const isPrimary = mutation.op === 'delete' ? undefined : mutation.input.isPrimary
  const request = mutation.op === 'create'
    ? { op: mutation.op, isPrimary, identity: identity! }
    : mutation.op === 'update' ? { op: mutation.op, targetId: mutation.input.id, isPrimary, identity }
      : { op: mutation.op, targetId: mutation.input.id }
  const plan = planContactPointMutation({
    parentKind: parent.kind, entityId: parent.id, kind, projection: readProjection(parent, kind), primary, target,
  }, request)

  const typeScope = { ...scopeOf(parent), parentKind: parent.kind }
  const token = mutation.op === 'delete' ? undefined : mutation.input.type
  if (token !== undefined) {
    await assertContactPointType(em, ctx.container, { ...typeScope, token, storedToken: target?.type })
  }
  const affectedIds = plan.affected.map(entry => entry.id)
  const before = rows.filter(row => !row.isPrimary).length
  const becomesPrimary = isPrimary ?? target?.isPrimary ?? false
  const after = before + affectedIds.length - Number(!!target && !target.isPrimary)
    + Number(mutation.op !== 'delete' && !becomesPrimary)
  if (exceedsNonPrimaryLimit({ before, after })) throw await contactPointLimit()
  const destination = identity ?? target
  if (mutation.op !== 'delete' && destination && rows.some(row =>
    row.id !== targetId && contactPointIdentityKey(row) === contactPointIdentityKey(destination),
  )) throw await contactPointDuplicate()

  if (target && mutation.op === 'update' && isUnchangedUpdate(target, {
    affected: affectedIds.length, projection: plan.projection, identity, token, isPrimary: becomesPrimary,
  })) return unchangedResult(em, ctx, parent, target)
  if (plan.projection && mutation.input.entityUpdatedAt) {
    assertOptimisticLock({
      resourceKind: parentResourceKind(parent.kind), resourceId: parent.id,
      current: previous, expected: mutation.input.entityUpdatedAt,
    })
  }
  const changedRows = await loadContactPointSnapshotsForWrite(em, parent, kind, targetId ? [targetId, ...affectedIds] : affectedIds)
  const affected = changedRows.filter(row => affectedIds.includes(row.id))
  target = changedRows.find(row => row.id === targetId) ?? null
  if ((targetId && !target) || affected.length !== affectedIds.length) throw await contactPointNotFound()
  const guards = contactPointGuards(em, ctx, parent)
  if (plan.projection) await guards.parent(plan.projection, mutation.input.entityUpdatedAt)
  for (const row of affected) await guards.child({ operation: 'update', id: row.id, isPrimary: false })
  const changes: ContactPointRowChange[] = []
  for (const row of affected) {
    const snapshot = snapshotContactPoint(row, parent.kind)
    row.isPrimary = false
    row.updatedAt = nextVersion(row.updatedAt)
    changes.push({ before: snapshot, after: snapshotContactPoint(row, parent.kind), change: 'updated' })
  }
  if (affected.length) await em.flush()
  const snapshot = target && snapshotContactPoint(target, parent.kind)
  const row = target ?? em.create(CustomerContactPoint, {
    id: randomUUID(), ...scopeOf(parent), entity: parent, kind, ...identity!, type: token ?? null,
    isPrimary: becomesPrimary, updatedAt: nextVersion(null), deletedAt: null,
  })
  if (target) {
    target.updatedAt = nextVersion(target.updatedAt)
    if (mutation.op === 'delete') {
      target.deletedAt = target.updatedAt
    } else {
      if (identity) {
        if (contactPointIdentityKey(target) !== contactPointIdentityKey(identity)) {
          target.deliveryStatus = 'unknown'
          target.deliveryStatusAt = null
          target.deliverySource = null
        }
        Object.assign(target, identity)
      }
      if (token !== undefined) target.type = token
      target.isPrimary = becomesPrimary
    }
  }
  const projection = plan.projection && setProjection(parent, kind, plan.projection.after) ? plan.projection : null
  changes.push({
    before: snapshot, after: snapshotContactPoint(row, parent.kind),
    change: mutation.op === 'delete' ? 'deleted' : target ? 'updated' : 'created',
  })
  await em.flush()
  if (projection) await advanceParentVersion(em, parent, previous)
  if (mutation.op === 'delete') markPurged(changes, await applyTombstoneRetention(em, parent, kind, guards))
  return mutationResult(em, ctx, parent, changes, projection, row.id)
}

function markPurged(changes: ContactPointRowChange[], purged: readonly string[]) {
  for (const change of changes) {
    if (change.after && purged.includes(change.after.id)) change.purged = true
  }
}

function isUnchangedUpdate(target: CustomerContactPoint, change: {
  affected: number
  projection: ContactPointPlan['projection']
  identity: ContactPointIdentity | undefined
  token: string | null | undefined
  isPrimary: boolean
}) {
  const { identity, token } = change
  return !change.affected && !change.projection && change.isPrimary === target.isPrimary
    && (token === undefined || token === (target.type ?? null))
    && (!identity || (identity.value === target.value && identity.normalizedValue === target.normalizedValue
      && identity.normalizationState === target.normalizationState))
}

async function unchangedResult(em: EntityManager, ctx: CommandRuntimeContext, parent: CustomerEntity,
  target: CustomerContactPoint): Promise<Logged<MutationResponse>> {
  const current = snapshotContactPoint(target, parent.kind)
  const labels = await resolveLabels(em, ctx, parent, [{ before: current, after: current, change: 'updated' }])
  return {
    item: serializeContactPointItem(current, { typeEntry: (current.type && labels.get(current.type)) || null }),
    changedPoints: [], entityUpdatedAt: parent.updatedAt.toISOString(), projectionChanged: [],
    [logData]: { ...scopeOf(parent), parentKind: parent.kind, entityId: parent.id, resourceId: target.id,
      rows: [], projection: null, advanced: false, unchanged: true },
  }
}

async function resolveLabels(em: EntityManager, ctx: CommandRuntimeContext, parent: CustomerEntity, changes: ContactPointRowChange[]) {
  const tokens = [...new Set(changes.flatMap(({ after }) => after?.type ? [after.type] : []))]
  if (!tokens.length) return new Map<string, ContactPointItem['typeEntry']>()
  return resolveTypeEntries(em, ctx.container, { ...scopeOf(parent), parentKind: parent.kind, tokens })
}

async function effects(em: EntityManager, ctx: CommandRuntimeContext, parent: CustomerEntity,
  changes: ContactPointRowChange[], advanced: boolean, undo = false) {
  emitContactPointEvents(em, ctx, changes)
  if (advanced) await emitParentVersionSideEffects({ ...ctx, transactionalEm: em }, parent, { undo })
}

function serializeChanges(changes: ContactPointRowChange[], labels: Map<string, ContactPointItem['typeEntry']>, excludeId?: string) {
  return changes.flatMap(({ after, change, purged }) => !after || purged || after.id === excludeId ? []
    : [serializeChangedPoint(after, change, (after.type && labels.get(after.type)) || null)])
}

async function mutationResult(em: EntityManager, ctx: CommandRuntimeContext, parent: CustomerEntity,
  rows: ContactPointRowChange[], projection: ContactPointPlan['projection'], resourceId: string): Promise<Logged<MutationResponse>> {
  const target = rows.find(change => change.after?.id === resourceId)?.after
  if (!target) throw new Error('[internal] Missing contact point result')
  const labels = await resolveLabels(em, ctx, parent, rows)
  const changedPoints = serializeChanges(rows, labels, resourceId)
  const item = serializeContactPointItem(target, { typeEntry: (target.type && labels.get(target.type)) || null })
  await effects(em, ctx, parent, rows, !!projection)
  return {
    ...(target.deletedAt ? { id: resourceId, deletedAt: target.deletedAt, updatedAt: target.updatedAt } : { item }),
    changedPoints, entityUpdatedAt: parent.updatedAt.toISOString(), projectionChanged: projection ? [projection.kind] : [],
    [logData]: { ...scopeOf(parent), parentKind: parent.kind, entityId: parent.id, resourceId, rows, projection, advanced: !!projection },
  }
}

async function executeReconcile(raw: unknown, ctx: CommandRuntimeContext): Promise<Logged<ContactPointReconcileResult>> {
  const tenantId = await trustedTenant(ctx)
  const input = contactPointReconcileSchema.parse(raw)
  if (input.tenantId !== tenantId) throw await contactPointNotFound()
  const em = ctx.transactionalEm ?? ctx.container.resolve<EntityManager>('em').fork()
  return transaction(em, async () => {
    const parent = await scopedParent(em, ctx, input.entityId, input, () => ctx.beforeTransactionalWrite?.(em, input) ?? Promise.resolve())
    const previousEntityUpdatedAt = parent.updatedAt.toISOString()
    await ctx.beforeTransactionalWrite?.(em, input)
    for (const kind of CONTACT_POINT_KINDS) await assertContactProjectionReadable(parent, kind)
    const projection = { email: readProjection(parent, 'email'), phone: readProjection(parent, 'phone') }
    const { changes: rows, plan: reconciliationPlan } = await materializeContactProjection(em, parent, input.kinds, { guards: contactPointGuards(em, ctx, parent) })
    const reconciliation: ContactPointReconcileResult['reconciliation'] = { email: 'reconciled', phone: 'reconciled' }
    for (const kind of CONTACT_POINT_KINDS) {
      if (input.kinds.includes(kind)) continue
      const primary = await findPrimary(em, parent, kind)
      if (isEncryptedPayloadShape(primary?.value) || isEncryptedPayloadShape(primary?.normalizedValue)
        || !isKindReconciled(parent, kind, primary)) {
        reconciliation[kind] = 'required'
      }
    }
    const labels = await resolveLabels(em, ctx, parent, rows)
    await effects(em, ctx, parent, rows, !!rows.length)
    return {
      changedPoints: serializeChanges(rows, labels), previousEntityUpdatedAt,
      entityUpdatedAt: parent.updatedAt.toISOString(), reconciliation,
      projection,
      [logData]: { ...scopeOf(parent), parentKind: parent.kind, entityId: parent.id, resourceId: parent.id,
        rows, projection: null, advanced: !!rows.length, reconciliationPlan },
    }
  })
}

type ReplayRow = {
  current: CustomerContactPoint | null
  before: ContactPointSnapshot | null
  desired: ContactPointSnapshot | null
}

async function prepareReplay(em: EntityManager, parent: CustomerEntity, kind: ContactPointKind, undo: UndoData, direction: 'undo' | 'redo') {
  const live = await loadLiveContactPoints(em, parent, kind)
  const ids = undo.rows.map(change => (change.after ?? change.before)!.id)
  const stored = await loadContactPointSnapshotsForWrite(em, parent, kind, ids)
  const updates: ReplayRow[] = []
  for (const change of undo.rows) {
    const expected = direction === 'undo' ? change.after : change.before
    const desired = direction === 'undo' ? change.before : change.after
    const id = (expected ?? desired)!.id
    const current = stored.find(row => row.id === id) ?? null
    if (!!current !== !!expected) throw await contactPointReplayConflict()
    if (current && expected) {
      if (direction === 'undo') {
        const version = current.updatedAt.toISOString()
        if (version !== expected.updatedAt) throw contactPointVersionConflict(version, expected.updatedAt)
        if ((current.deletedAt?.toISOString() ?? null) !== expected.deletedAt) throw await contactPointReplayConflict()
      } else if (!contentEqualsSnapshot(current, expected)) {
        throw await contactPointReplayConflict()
      }
    }
    updates.push({ current, desired, before: current && snapshotContactPoint(current, parent.kind) })
  }
  const resulting = [
    ...live.filter(row => !ids.includes(row.id)),
    ...updates.flatMap(({ desired }) => desired && !desired.deletedAt ? [desired] : []),
  ]
  if (new Set(resulting.map(contactPointIdentityKey)).size !== resulting.length) throw await contactPointDuplicate()
  if (resulting.filter(row => row.isPrimary).length > 1 || exceedsNonPrimaryLimit({
    before: live.filter(row => !row.isPrimary).length, after: resulting.filter(row => !row.isPrimary).length,
  })) throw await contactPointReplayConflict()
  return updates
}

function restoreReplayRow(em: EntityManager, parent: CustomerEntity, entry: ReplayRow): ContactPointRowChange {
  const { current, desired, before } = entry
  if (!desired) {
    if (current) em.remove(current)
    return { before, after: null, change: 'deleted' }
  }
  const row = current ?? em.create(CustomerContactPoint, {
    id: desired.id, ...scopeOf(parent), entity: parent, kind: desired.kind, value: desired.value,
    normalizedValue: desired.normalizedValue,
  })
  restoreContactPoint(row, desired, { previous: current?.updatedAt ?? new Date(desired.updatedAt) })
  return { before, after: snapshotContactPoint(row, parent.kind), change: desired.deletedAt ? 'deleted' : before && !before.deletedAt ? 'updated' : 'created' }
}

async function replayTarget(logEntry: CommandUndoLogEntry, ctx: CommandRuntimeContext) {
  const tenantId = await trustedTenant(ctx)
  const undo = extractUndoPayload<UndoData>(logEntry)
  const resourceId = logEntry.resourceId
  const loggedTarget = undo?.rows?.find(row => row.after?.id === resourceId)?.after
  if (!resourceId || !loggedTarget || !undo) throw await contactPointReplayConflict()
  const { organizationId, entityId, kind } = loggedTarget
  if (tenantId !== loggedTarget.tenantId || tenantId !== logEntry.tenantId || organizationId !== logEntry.organizationId) {
    throw await contactPointNotFound()
  }
  const em = ctx.transactionalEm
  if (!em) throw new Error('[internal] Contact point replay requires a transaction-bound entity manager')
  return { em, tenantId, organizationId, entityId, kind, parentKind: loggedTarget.parentKind, undo, resourceId }
}

async function replay(direction: 'redo', logEntry: CommandUndoLogEntry, ctx: CommandRuntimeContext, input: unknown): Promise<Logged<MutationResponse>>
async function replay(direction: 'undo', logEntry: CommandUndoLogEntry, ctx: CommandRuntimeContext): Promise<void>
async function replay(direction: 'undo' | 'redo', logEntry: CommandUndoLogEntry, ctx: CommandRuntimeContext, input?: unknown): Promise<Logged<MutationResponse> | void> {
  const { em, tenantId, organizationId, entityId, kind, undo, resourceId } = await replayTarget(logEntry, ctx)
  return transaction(em, async () => {
    const parent = await scopedParent(em, ctx, entityId, { tenantId, organizationId })
    const previous = parent.updatedAt
    for (const { before, after } of undo.rows) {
      if ((!before && !after) || (before && after && before.id !== after.id)) throw await contactPointReplayConflict()
      for (const row of [before, after]) {
        if (row && (row.kind !== kind || row.parentKind !== parent.kind || row.entityId !== parent.id
          || row.organizationId !== organizationId || row.tenantId !== tenantId)) throw await contactPointNotFound()
      }
    }
    await requireReconciled(em, parent, kind)
    const projection = undo.projection && (direction === 'undo'
      ? { kind, before: undo.projection.after, after: undo.projection.before } : undo.projection)
    if (projection && (projection.kind !== kind || readProjection(parent, kind) !== projection.before)) {
      throw await contactPointReplayConflict()
    }
    const updates = await prepareReplay(em, parent, kind, undo, direction)
    if (direction === 'redo') await ctx.beforeTransactionalWrite?.(em, input)
    const guards = contactPointGuards(em, ctx, parent)
    if (projection) await guards.parent(projection)
    for (const entry of updates) {
      await guards.restore((entry.before ?? entry.desired)!.id, entry.desired, !!entry.before)
    }
    const changes: ContactPointRowChange[] = []
    const becomesPrimary = ({ desired }: ReplayRow) => desired && desired.isPrimary && !desired.deletedAt
    for (const entry of updates.filter(entry => !becomesPrimary(entry))) changes.push(restoreReplayRow(em, parent, entry))
    if (changes.length && updates.some(becomesPrimary)) await em.flush()
    for (const entry of updates.filter(becomesPrimary)) changes.push(restoreReplayRow(em, parent, entry))
    if (projection) setProjection(parent, kind, projection.after)
    await em.flush()
    if (projection) await advanceParentVersion(em, parent, previous)
    if (changes.some(change => change.after?.deletedAt && !change.before?.deletedAt)) {
      markPurged(changes, await applyTombstoneRetention(em, parent, kind, guards))
    }
    if (direction === 'redo') return mutationResult(em, ctx, parent, changes, projection, resourceId)
    await effects(em, ctx, parent, changes, !!projection, true)
  })
}

async function buildLog(op: Mutation['op'] | 'reconcile', data: LogData): Promise<CommandLogMetadata> {
  if (data.unchanged) return { skipLog: true }
  const { translate } = await resolveTranslations()
  const { parentKind, entityId, resourceId, tenantId, organizationId, rows, projection } = data
  const kind = parentResourceKind(parentKind)
  const labels = {
    create: 'Create contact point', update: 'Update contact point',
    delete: 'Delete contact point', reconcile: 'Reconcile contact points',
  }
  return {
    actionLabel: translate(`customers.audit.contactPoints.${op}`, labels[op]),
    resourceId, resourceKind: op === 'reconcile' ? CONTACT_POINT_RECONCILE_RESOURCE_KIND : CONTACT_POINT_RESOURCE_KIND,
    tenantId, organizationId, parentResourceId: entityId, parentResourceKind: kind,
    ...buildContactPointLogSnapshots({
      before: rows.flatMap(change => change.before ? [change.before] : []),
      after: rows.flatMap(change => change.after && !change.purged ? [change.after] : []),
      projection,
    }),
    payload: { undo: { rows, projection }, ...(data.reconciliationPlan && { plan: data.reconciliationPlan }) },
    ...(data.advanced && { context: { cacheAliases: [kind] } }),
  }
}

function childCommand(op: Mutation['op']): Omit<CommandHandler<unknown, Logged<MutationResponse>>, 'id'> {
  return {
    isUndoable: true,
    atomicReplay: true,
    // The bus accepts either pair. Check the live parent before claiming the log and again during replay.
    replayAuthorization: {
      features: [
        ['customers.people.view', 'customers.people.manage'],
        ['customers.companies.view', 'customers.companies.manage'],
      ],
    },
    async authorizeReplay({ ctx, logEntry }) {
      const target = await replayTarget(logEntry, ctx)
      const { parentKind } = await authorizeLockedParent(target.em, ctx, target.entityId, target)
      if (parentKind !== target.parentKind) throw await contactPointReplayConflict()
    },
    async execute(raw, ctx) {
      const tenantId = await trustedTenant(ctx)
      const mutation = parseMutation(op, raw)
      if (mutation.input.tenantId !== tenantId) throw await contactPointNotFound()
      const em = ctx.transactionalEm ?? ctx.container.resolve<EntityManager>('em').fork()
      return transaction(em, () => applyMutation(em, ctx, mutation))
    },
    buildLog: ({ result }) => buildLog(op, result[logData]),
    undo: ({ logEntry, ctx }) => replay('undo', logEntry, ctx),
    redo: ({ logEntry, ctx, input }) => replay('redo', logEntry, ctx, input),
  }
}

const reconcileCommand: CommandHandler<unknown, Logged<ContactPointReconcileResult>> = {
  id: 'customers.contact_points.reconcile',
  isUndoable: false,
  execute: executeReconcile,
  buildLog: ({ result }) => buildLog('reconcile', result[logData]),
}

registerCommand({ id: 'customers.contact_points.create', ...childCommand('create') })
registerCommand({ id: 'customers.contact_points.update', ...childCommand('update') })
registerCommand({ id: 'customers.contact_points.delete', ...childCommand('delete') })
registerCommand(reconcileCommand)
