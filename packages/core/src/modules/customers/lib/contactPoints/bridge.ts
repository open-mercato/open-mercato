import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import {
  beginTransactionLifetime, completeTransactionLifetime, getTransactionLifetime, onTransactionLifetimeComplete,
  type TransactionOutcome,
} from '@open-mercato/shared/lib/commands/transaction-lifetime'
import { getUniqueViolationConstraint } from '@open-mercato/shared/lib/db/pg-errors'
import { CustomerContactPoint, type CustomerEntity } from '../../data/entities'
import { buildContactPointIdentity, contactPointIdentityKey, type ContactPointIdentity } from './canonical'
import type { ContactPointGuards } from './cascadeGuards'
import { CONTACT_POINT_KINDS, type ContactPointKind } from './constants'
import {
  contactPointPrimaryInvariant, contactPointReplayConflict, contactPointVersionConflict, reportContactPointPrimaryInvariant,
} from './errors'
import { readProjection, setProjection } from './projection'
import {
  assertContactProjectionReadable, ensureContactProjectionMaterialized, loadContactPointSnapshotsForWrite, loadLiveContactPoints,
} from './reconcile'
import { applyTombstoneRetention } from './retention'
import { contentEqualsSnapshot, restoreContactPoint, snapshotContactPoint } from './snapshots'
import type { ContactPointRowChange, ContactPointSnapshot } from './types'
import { nextVersion } from './versions'

type ProjectionKeys = { primaryEmail?: string | null; primaryPhone?: string | null }
type ProjectionDelta = { before: string | null; after: string | null }
type RowGroup = { before: ContactPointSnapshot[]; after: ContactPointSnapshot[] }
type BridgeTransition = { id: string | null; action: 'overwrite' | 'promote' | 'demote' | 'soft-delete' | 'create' }
type BridgeGroup = RowGroup & { createdIds: string[]; softDeletedIds: string[]; purgedIds?: string[]; transitions: BridgeTransition[] }
type KindDelta = { projection: ProjectionDelta; reconciled: RowGroup; bridged: BridgeGroup }
type Sibling = ContactPointIdentity & Pick<CustomerContactPoint, 'kind' | 'id' | 'isPrimary'> & { deletedAt?: Date | string | null }
type RedoIds = Partial<Record<ContactPointKind, string>>
export type LegacyNormalizer = (kind: ContactPointKind, value: string | null) => string | null
export type LegacyUpdateLog = { version: 1; kinds: Partial<Record<ContactPointKind, KindDelta>> }
export type LegacyUpdateReplay = Partial<Record<ContactPointKind, { projection: ProjectionDelta; bridged?: BridgeGroup }>>
export type ParentContactLog = LegacyUpdateLog | { version: 1; created: ContactPointSnapshot[] } | {
  version: 1; rows: ContactPointSnapshot[]; projection: Record<ContactPointKind, string | null>
}

const commandLogs = new WeakMap<object, ParentContactLog>()

export function rememberParentContactLog<Result extends object>(result: Result, log: ParentContactLog): Result {
  commandLogs.set(result, log)
  return result
}

export function parentContactLog(result: object | undefined | null): ParentContactLog | undefined {
  return result ? commandLogs.get(result) : undefined
}

async function joinParentContactTransaction<Result>(
  baseEm: EntityManager, work: (em: EntityManager, eventEm: EntityManager) => Promise<Result>,
): Promise<Result> {
  const nested: { settle?: (outcome: TransactionOutcome) => Promise<void> } = {}
  try {
    const result = await baseEm.transactional(async (em) => {
      if (em === baseEm) throw new Error('[internal] Nested parent contact writes require a savepoint EntityManager')
      const lifetime = beginTransactionLifetime(em)
      const inNestedScope = AsyncLocalStorage.snapshot()
      nested.settle = (outcome) => inNestedScope(() => completeTransactionLifetime(em, lifetime, outcome))
      return work(em, em)
    })
    if (nested.settle) onTransactionLifetimeComplete(baseEm, nested.settle)
    return result
  } catch (error) {
    await nested.settle?.('rolled_back')
    throw error
  }
}

export async function withParentContactTransaction<Result>(
  baseEm: EntityManager, work: (em: EntityManager, eventEm: EntityManager) => Promise<Result>,
): Promise<Result> {
  if (getTransactionLifetime(baseEm)) return joinParentContactTransaction(baseEm, work)
  const run = () => baseEm.transactional((em) => {
    if (em !== baseEm) {
      const lifetime = beginTransactionLifetime(em)
      const inWriteScope = AsyncLocalStorage.snapshot()
      onTransactionLifetimeComplete(baseEm, (outcome) => inWriteScope(() => completeTransactionLifetime(em, lifetime, outcome)))
    }
    return work(em, baseEm)
  })
  const isInTransaction = (baseEm as { isInTransaction?: () => boolean }).isInTransaction
  if (typeof isInTransaction === 'function' && isInTransaction.call(baseEm)) {
    throw new Error('[internal] Parent contact writes inside a transaction require its transaction lifetime')
  }
  await Promise.resolve()
  const lifetime = beginTransactionLifetime(baseEm)
  let result: Result
  try {
    result = await run()
  } catch (error) {
    await completeTransactionLifetime(baseEm, lifetime, 'rolled_back')
    throw error
  }
  await completeTransactionLifetime(baseEm, lifetime, 'committed')
  return result
}

const projectionKey = { email: 'primaryEmail', phone: 'primaryPhone' } as const

export function hasLegacyProjectionKeys(input: ProjectionKeys): boolean {
  return input.primaryEmail !== undefined || input.primaryPhone !== undefined
}

export function classifyLegacyProjectionKeys(parent: ProjectionKeys, input: ProjectionKeys, normalize: LegacyNormalizer) {
  return CONTACT_POINT_KINDS.filter((kind) => {
    const field = projectionKey[kind]
    const value = input[field]
    return value !== undefined && normalize(kind, value) !== (parent[field] ?? null)
  })
}

function legacyIdentity(kind: ContactPointKind, value: string | null) {
  return value === null ? null : buildContactPointIdentity({ kind, value, allowLegacyUnparsed: true })
}

export function planLegacyBridge(rows: readonly Sibling[], kind: ContactPointKind, value: string | null): BridgeTransition[] {
  const live = rows.filter(row => row.kind === kind && !row.deletedAt)
  const primary = live.find(row => row.isPrimary)
  const identity = legacyIdentity(kind, value)
  if (!identity) return primary ? [{ id: primary.id, action: 'soft-delete' }] : []
  const key = contactPointIdentityKey(identity)
  if (primary && contactPointIdentityKey(primary) === key) return []
  const match = live.find(row => !row.isPrimary && contactPointIdentityKey(row) === key)
  if (match) {
    const transitions: BridgeTransition[] = []
    if (primary) transitions.push({ id: primary.id, action: 'demote' })
    transitions.push({ id: match.id, action: 'promote' })
    return transitions
  }
  return primary ? [{ id: primary.id, action: 'overwrite' }] : [{ id: null, action: 'create' }]
}

function groupSnapshots(changes: ContactPointRowChange[]): RowGroup {
  return {
    before: changes.flatMap(change => change.before ? [change.before] : []),
    after: changes.flatMap(change => change.after && !change.purged ? [change.after] : []),
  }
}

async function mapBridgeConstraint(error: unknown): Promise<never> {
  switch (getUniqueViolationConstraint(error)) {
    case 'customer_contact_points_pkey': throw await contactPointReplayConflict()
    case 'customer_contact_points_primary_uniq':
      reportContactPointPrimaryInvariant(error, {})
      throw await contactPointPrimaryInvariant()
    default: throw error
  }
}

export async function applyLegacyContactProjection(
  em: EntityManager, parent: CustomerEntity, { kind, value, redoIds }: { kind: ContactPointKind; value: string | null; redoIds?: RedoIds },
  guards: ContactPointGuards,
): Promise<BridgeGroup & { changes: ContactPointRowChange[] }> {
  const live = await loadLiveContactPoints(em, parent, kind, 'identity')
  const transitions = planLegacyBridge(live, kind, value)
  const rows = await loadContactPointSnapshotsForWrite(em, parent, kind, transitions.flatMap(({ id }) => id === null ? [] : [id]))
  const identity = legacyIdentity(kind, value)
  const changes: ContactPointRowChange[] = []
  const createdIds: string[] = []
  const softDeletedIds: string[] = []
  const purgedIds: string[] = []
  for (const { id, action } of transitions) {
    if (!id) continue
    if (action === 'soft-delete') await guards.child({ operation: 'delete', id })
    else if (action === 'overwrite' && identity) await guards.child({ operation: 'update', id, value: identity.value })
    else await guards.child({ operation: 'update', id, isPrimary: action === 'promote' })
  }
  for (const { id, action } of transitions) {
    if (action === 'create') {
      if (!identity) throw new Error('[internal] Missing primary contact point identity')
      const createdId = redoIds?.[kind] ?? randomUUID()
      await guards.child({ operation: 'create', id: createdId, kind, value: identity.value, isPrimary: true })
      const now = nextVersion(null)
      const row = em.create(CustomerContactPoint, {
        ...identity, id: createdId, entity: parent, tenantId: parent.tenantId, organizationId: parent.organizationId,
        kind, type: null, isPrimary: true, deliveryStatus: 'unknown', deliveryStatusAt: null, deliverySource: null,
        deletedAt: null, createdAt: now, updatedAt: now,
      })
      createdIds.push(row.id)
      changes.push({ before: null, after: snapshotContactPoint(row, parent.kind), change: 'created' })
    } else {
      const row = rows.find(candidate => candidate.id === id)
      if (!row) throw await contactPointReplayConflict()
      const before = snapshotContactPoint(row, parent.kind)
      row.updatedAt = nextVersion(row.updatedAt)
      if (action === 'soft-delete') {
        row.deletedAt = row.updatedAt
        softDeletedIds.push(row.id)
      } else if (action === 'overwrite') {
        Object.assign(row, identity, { deliveryStatus: 'unknown', deliveryStatusAt: null, deliverySource: null })
      } else {
        row.isPrimary = action === 'promote'
      }
      changes.push({ before, after: snapshotContactPoint(row, parent.kind), change: row.deletedAt ? 'deleted' : 'updated' })
    }
    await em.flush().catch(mapBridgeConstraint)
    if (action === 'soft-delete' && id && (await applyTombstoneRetention(em, parent, kind, guards)).includes(id)) {
      purgedIds.push(id)
      changes[changes.length - 1].purged = true
    }
  }
  return { ...groupSnapshots(changes), createdIds, softDeletedIds, ...(purgedIds.length ? { purgedIds } : {}), transitions, changes }
}

export function reconcileBeforeLegacyWrite(em: EntityManager, parent: CustomerEntity, kinds: readonly ContactPointKind[], guards: ContactPointGuards) {
  return ensureContactProjectionMaterialized(em, parent, kinds, { parentVersion: 'caller', guards }).catch(mapBridgeConstraint)
}

export async function validateLiveSiblingSet(rows: readonly Sibling[]): Promise<void> {
  const live = rows.filter(row => !row.deletedAt)
  const identities = new Set(live.map(contactPointIdentityKey))
  if (identities.size !== live.length || live.filter(row => row.isPrimary).length > 1) throw await contactPointReplayConflict()
}

export async function createParentContactPoints(
  em: EntityManager, parent: CustomerEntity,
  projection: Record<ContactPointKind, string | null>,
  guards: ContactPointGuards,
) {
  const changes: ContactPointRowChange[] = []
  for (const kind of CONTACT_POINT_KINDS) {
    const value = projection[kind]
    if (value !== null) changes.push(...(await applyLegacyContactProjection(em, parent, { kind, value }, guards)).changes)
  }
  return { created: groupSnapshots(changes).after, changes }
}

export function resolveLegacyUpdateReplay(
  log: LegacyUpdateLog | undefined, before: ProjectionKeys | null | undefined, after: ProjectionKeys | null | undefined,
  input: unknown, normalize: LegacyNormalizer,
): LegacyUpdateReplay {
  if (log) return log.kinds
  const replay: LegacyUpdateReplay = {}
  const original = input && typeof input === 'object' && '__redoInput' in input ? input.__redoInput : input
  if (!before || !after || !original || typeof original !== 'object') return replay
  for (const kind of CONTACT_POINT_KINDS) {
    const field = projectionKey[kind]
    const value = (original as Record<string, unknown>)[field]
    if (value !== null && typeof value !== 'string') continue
    const previous = before[field] ?? null
    const next = after[field] ?? null
    if (previous !== next && normalize(kind, value) === next) replay[kind] = { projection: { before: previous, after: next } }
  }
  return replay
}

export async function assertAbsentParentUpdateUndoable(replay: LegacyUpdateReplay): Promise<void> {
  if (CONTACT_POINT_KINDS.some(kind => replay[kind]?.bridged?.after.length || replay[kind]?.bridged?.purgedIds?.length)) {
    throw await contactPointReplayConflict()
  }
}

export function stripUnchangedProjectionKeys<Input extends ProjectionKeys>(input: Input, replay: LegacyUpdateReplay): Input {
  const result = { ...input }
  for (const kind of CONTACT_POINT_KINDS) if (!replay[kind]) delete result[projectionKey[kind]]
  return result
}

type FencedRow = { current: CustomerContactPoint; before: ContactPointSnapshot; desired: ContactPointSnapshot | undefined }

async function fenceBridgeReplay(
  em: EntityManager, parent: CustomerEntity, replay: LegacyUpdateReplay, direction: 'undo' | 'redo',
): Promise<FencedRow[]> {
  const updates: FencedRow[] = []
  for (const kind of CONTACT_POINT_KINDS) {
    const delta = replay[kind]
    if (!delta) continue
    await assertContactProjectionReadable(parent, kind)
    const undo = direction === 'undo'
    if (readProjection(parent, kind) !== (undo ? delta.projection.after : delta.projection.before)) throw await contactPointReplayConflict()
    const { bridged } = delta
    if (!bridged) continue
    if (undo && bridged.purgedIds?.length) throw await contactPointReplayConflict()
    const expected = undo ? bridged.after : bridged.before
    const desired = undo ? bridged.before : bridged.after
    const snapshots = [...expected, ...desired]
    if (snapshots.some(row => row.kind !== kind || row.entityId !== parent.id || row.parentKind !== parent.kind
      || row.organizationId !== parent.organizationId || row.tenantId !== parent.tenantId)) throw await contactPointReplayConflict()
    const ids = new Set(snapshots.map(row => row.id))
    const live = await loadLiveContactPoints(em, parent, kind, 'identity')
    const rows = await loadContactPointSnapshotsForWrite(em, parent, kind, [...ids])
    if (rows.length !== expected.length) throw await contactPointReplayConflict()
    for (const snapshot of expected) {
      const row = rows.find(candidate => candidate.id === snapshot.id)
      if (!row) throw await contactPointReplayConflict()
      if (undo) {
        if (row.updatedAt.toISOString() !== snapshot.updatedAt) throw contactPointVersionConflict(row.updatedAt, snapshot.updatedAt)
        if ((row.deletedAt?.toISOString() ?? null) !== snapshot.deletedAt) throw await contactPointReplayConflict()
        updates.push({ current: row, before: snapshotContactPoint(row, parent.kind), desired: desired.find(item => item.id === row.id) })
      } else if (!contentEqualsSnapshot(row, snapshot)) {
        throw await contactPointReplayConflict()
      }
    }
    if (!undo) {
      const plan = planLegacyBridge(live, kind, delta.projection.after)
      if (plan.length !== bridged.transitions.length || plan.some(({ action, id }, index) =>
        action !== bridged.transitions[index].action || id !== bridged.transitions[index].id)) throw await contactPointReplayConflict()
    }
    await validateLiveSiblingSet([...live.filter(row => !ids.has(row.id)), ...desired])
  }
  return updates
}

export type PreparedLegacyUpdate = {
  kinds: Array<{ kind: ContactPointKind; projection: ProjectionDelta }>
  reconciled: ContactPointRowChange[]
  redoIds: RedoIds
}

export async function prepareLegacyUpdate(
  em: EntityManager, parent: CustomerEntity, input: ProjectionKeys, normalize: LegacyNormalizer, replay: LegacyUpdateReplay | undefined,
  guards: ContactPointGuards,
): Promise<PreparedLegacyUpdate> {
  if (replay) await fenceBridgeReplay(em, parent, replay, 'redo')
  for (const kind of CONTACT_POINT_KINDS) {
    const submitted = input[projectionKey[kind]]
    const delta = replay?.[kind]
    if (delta && (submitted === undefined || normalize(kind, submitted) !== delta.projection.after)) throw await contactPointReplayConflict()
    if (submitted !== undefined) await assertContactProjectionReadable(parent, kind)
  }
  const changed = classifyLegacyProjectionKeys(parent, input, normalize)
  const redoIds: RedoIds = {}
  const kinds = changed.map(kind => {
    const id = replay?.[kind]?.bridged?.createdIds[0]
    if (id) redoIds[kind] = id
    return { kind, projection: { before: readProjection(parent, kind), after: normalize(kind, input[projectionKey[kind]] ?? null) } }
  })
  const reconciled = changed.length ? await reconcileBeforeLegacyWrite(em, parent, changed, guards) : []
  return { kinds, reconciled, redoIds }
}

export function writeLegacyUpdateProjections(parent: CustomerEntity, prepared: PreparedLegacyUpdate): void {
  for (const { kind, projection } of prepared.kinds) setProjection(parent, kind, projection.after)
}

export async function finishLegacyUpdate(em: EntityManager, parent: CustomerEntity, prepared: PreparedLegacyUpdate, guards: ContactPointGuards) {
  const log: LegacyUpdateLog = { version: 1, kinds: {} }
  const changes = [...prepared.reconciled]
  for (const { kind, projection } of prepared.kinds) {
    const { changes: bridgedChanges, ...bridged } = await applyLegacyContactProjection(em, parent, { kind, value: projection.after, redoIds: prepared.redoIds }, guards)
    const repaired = prepared.reconciled.filter(change => (change.after ?? change.before)?.kind === kind)
    log.kinds[kind] = { projection, reconciled: groupSnapshots(repaired), bridged }
    changes.push(...bridgedChanges)
  }
  return { log, changes }
}

export async function undoLegacyUpdate(em: EntityManager, parent: CustomerEntity, replay: LegacyUpdateReplay, guards: ContactPointGuards) {
  const updates = await fenceBridgeReplay(em, parent, replay, 'undo')
  const changes: ContactPointRowChange[] = []
  for (const { current, desired } of updates) await guards.restore(current.id, desired, true)
  updates.sort((left, right) => Number(!!left.desired?.isPrimary) - Number(!!right.desired?.isPrimary))
  for (const { current, before, desired } of updates) {
    if (desired) {
      restoreContactPoint(current, desired)
      changes.push({ before, after: snapshotContactPoint(current, parent.kind), change: before.deletedAt ? 'created' : 'updated' })
    } else {
      em.remove(current)
      changes.push({ before, after: null, change: 'deleted' })
    }
    await em.flush().catch(mapBridgeConstraint)
  }
  const historical = CONTACT_POINT_KINDS.filter(kind => replay[kind] && !replay[kind]?.bridged)
  if (historical.length) changes.push(...await reconcileBeforeLegacyWrite(em, parent, historical, guards))
  for (const kind of CONTACT_POINT_KINDS) {
    const delta = replay[kind]
    if (delta) setProjection(parent, kind, delta.projection.before)
  }
  if (historical.length) {
    await em.flush()
    for (const kind of historical) {
      const { projection } = replay[kind]!
      changes.push(...(await applyLegacyContactProjection(em, parent, { kind, value: projection.before }, guards)).changes)
    }
  }
  return changes
}
