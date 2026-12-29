import crypto from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import { getUniqueViolationConstraint } from '@open-mercato/shared/lib/db/pg-errors'
import type { DataExitSubjectActor } from '../../../lib/data-exit-subject-contract'
import { PrivacyGovernanceOperation, PrivacyGovernancePlan } from '../data/entities'
import {
  PRIVACY_ACTIVE_OPERATION_STATUSES,
  PRIVACY_OPERATION_LEASE_MS,
  PRIVACY_OPERATION_PLAN_TTL_MS,
  type PrivacyOperationKind,
  type PrivacyOperationStatus,
  type PrivacyOperationTriggerSource,
} from './constants'
import { PrivacyRequestError } from './errors'

export const PRIVACY_ACTIVE_OPERATION_UNIQUE_INDEX =
  'privacy_governance_operations_one_active_per_tenant_kind'

export type PrivacyUnresolvedStore = {
  code: string
  classId?: string
  moduleId?: string
  reason?: string
}

export type PrivacyOperationStatusView = {
  operationId: string
  kind: PrivacyOperationKind
  tenantId: string
  status: PrivacyOperationStatus
  triggerSource: PrivacyOperationTriggerSource
  planDigest: string
  counts: Record<string, unknown>
  unresolvedStores: PrivacyUnresolvedStore[]
  lastErrorCode: string | null
  attemptCount: number
  startedAt: string | null
  completedAt: string | null
  createdAt: string
  updatedAt: string
}

export function generatePlanToken(): string {
  return `prv_plan_${crypto.randomBytes(32).toString('base64url')}`
}

export function hashPlanToken(token: string): string {
  return crypto.createHash('sha256').update(token.trim()).digest('hex')
}

function canonicalizeForDigest(value: unknown): unknown {
  if (value === null || value === undefined) return null
  if (value instanceof Date) return value.toISOString()
  if (Array.isArray(value)) return value.map((item) => canonicalizeForDigest(item))
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(value as Record<string, unknown>).sort((a, b) => a.localeCompare(b, 'en'))) {
      const entry = (value as Record<string, unknown>)[key]
      if (entry !== undefined) {
        out[key] = canonicalizeForDigest(entry)
      }
    }
    return out
  }
  return value
}

export function computePlanDigest(payload: unknown): string {
  return crypto.createHash('sha256').update(JSON.stringify(canonicalizeForDigest(payload))).digest('hex')
}

function forkIsolatedEm(em: EntityManager): EntityManager {
  if (typeof (em as { fork?: unknown }).fork === 'function') {
    return em.fork({ clear: true, freshEventManager: true, useContext: false })
  }
  return em
}

async function acquireAdvisoryLock(tx: EntityManager, key: string): Promise<void> {
  if (typeof (tx as { execute?: unknown }).execute === 'function') {
    await tx.execute('select pg_advisory_xact_lock(hashtext(?))', [key])
  }
}

export type IssueGovernancePlanInput = {
  kind: PrivacyOperationKind
  tenantId: string
  actor: Pick<DataExitSubjectActor, 'userId' | 'isApiKey'>
  planDigest: string
  policySnapshot: Record<string, unknown>
  canApply: boolean
  targetDeletedAt?: Date | null
  confirmationPhrase?: string | null
  now?: Date
  ttlMs?: number
}

export type IssuedGovernancePlan = {
  plan: PrivacyGovernancePlan
  planHash: string
  planDigest: string
  expiresAt: Date
}

export async function issueGovernancePlan(
  em: EntityManager,
  input: IssueGovernancePlanInput,
): Promise<IssuedGovernancePlan> {
  const actorUserId = typeof input.actor.userId === 'string' ? input.actor.userId.trim() : ''
  if (!actorUserId) {
    throw new PrivacyRequestError('unauthorized')
  }
  const now = input.now ?? new Date()
  const ttlMs = input.ttlMs ?? PRIVACY_OPERATION_PLAN_TTL_MS
  const expiresAt = new Date(now.getTime() + ttlMs)
  const rawToken = generatePlanToken()
  const tokenHash = hashPlanToken(rawToken)
  const isolated = forkIsolatedEm(em)

  const plan = await isolated.transactional(async (tx) => {
    const repo = tx.getRepository(PrivacyGovernancePlan)
    const entity = repo.create({
      id: crypto.randomUUID(),
      tokenHash,
      planDigest: input.planDigest,
      kind: input.kind,
      tenantId: input.tenantId,
      actorUserId,
      actorIsApiKey: Boolean(input.actor.isApiKey),
      policySnapshotJson: input.policySnapshot,
      targetDeletedAt: input.targetDeletedAt ?? null,
      confirmationPhrase: input.confirmationPhrase ?? null,
      canApply: input.canApply,
      status: 'active',
      expiresAt,
      consumedAt: null,
      consumedOperationId: null,
      createdAt: now,
      updatedAt: now,
    })
    tx.persist(entity)
    await tx.flush()
    return entity
  })

  return {
    plan,
    planHash: rawToken,
    planDigest: input.planDigest,
    expiresAt,
  }
}

export type ConsumeGovernancePlanInput = {
  kind: PrivacyOperationKind
  tenantId: string
  actor: Pick<DataExitSubjectActor, 'userId' | 'isApiKey'>
  planHash: string
  triggerSource: PrivacyOperationTriggerSource
  initialCounts?: Record<string, unknown>
  now?: Date
  verifyBeforeConsume?: (tx: EntityManager, plan: PrivacyGovernancePlan) => Promise<void>
}

export async function consumePlanAndCreateOperation(
  em: EntityManager,
  input: ConsumeGovernancePlanInput,
): Promise<PrivacyGovernanceOperation> {
  const actorUserId = typeof input.actor.userId === 'string' ? input.actor.userId.trim() : ''
  if (!actorUserId) {
    throw new PrivacyRequestError('unauthorized')
  }
  const now = input.now ?? new Date()
  const tokenHash = hashPlanToken(input.planHash)
  const isolated = forkIsolatedEm(em)

  try {
    return await isolated.transactional(async (tx) => {
      await acquireAdvisoryLock(
        tx,
        `privacy_governance_op:${input.kind}:${input.tenantId.toLowerCase()}`,
      )

      const planRepo = tx.getRepository(PrivacyGovernancePlan)
      const opRepo = tx.getRepository(PrivacyGovernanceOperation)
      const plan = await planRepo.findOne({ tokenHash })

      if (
        !plan
        || plan.kind !== input.kind
        || plan.tenantId !== input.tenantId
        || plan.actorUserId !== actorUserId
        || plan.actorIsApiKey !== Boolean(input.actor.isApiKey)
      ) {
        throw new PrivacyRequestError('plan_mismatch')
      }

      if (plan.status === 'expired' || plan.expiresAt.getTime() <= now.getTime()) {
        throw new PrivacyRequestError('plan_expired')
      }

      const activeOperation = await opRepo.findOne({
        tenantId: input.tenantId,
        kind: input.kind,
        status: { $in: [...PRIVACY_ACTIVE_OPERATION_STATUSES] },
      })
      if (activeOperation) {
        throw new PrivacyRequestError('operation_in_progress', undefined, 409, {
          activeOperationId: activeOperation.id,
        })
      }

      if (plan.status !== 'active') {
        throw new PrivacyRequestError('plan_mismatch')
      }

      if (!plan.canApply) {
        throw new PrivacyRequestError('plan_blocked')
      }

      if (input.verifyBeforeConsume) {
        await input.verifyBeforeConsume(tx, plan)
      }

      const operation = opRepo.create({
        id: crypto.randomUUID(),
        kind: input.kind,
        triggerSource: input.triggerSource,
        tenantId: input.tenantId,
        actorUserId: input.actor.userId,
        actorIsApiKey: Boolean(input.actor.isApiKey),
        planId: plan.id,
        planDigest: plan.planDigest,
        status: 'queued',
        leaseId: null,
        leaseExpiresAt: null,
        attemptCount: 0,
        countsJson: input.initialCounts ?? {},
        unresolvedStoresJson: [],
        policySnapshotJson: plan.policySnapshotJson,
        lastErrorCode: null,
        startedAt: null,
        completedAt: null,
        createdAt: now,
        updatedAt: now,
      })
      tx.persist(operation)

      plan.status = 'consumed'
      plan.consumedAt = now
      plan.consumedOperationId = operation.id
      plan.updatedAt = now
      tx.persist(plan)

      await tx.flush()
      return operation
    })
  } catch (error) {
    if (getUniqueViolationConstraint(error) === PRIVACY_ACTIVE_OPERATION_UNIQUE_INDEX) {
      throw new PrivacyRequestError('operation_in_progress')
    }
    throw error
  }
}

export type CreateScheduledOperationInput = {
  kind: PrivacyOperationKind
  tenantId: string
  planDigest: string
  policySnapshot: Record<string, unknown>
  initialCounts?: Record<string, unknown>
  now?: Date
}

export async function createScheduledOperation(
  em: EntityManager,
  input: CreateScheduledOperationInput,
): Promise<{ created: boolean; operation: PrivacyGovernanceOperation | null }> {
  const now = input.now ?? new Date()
  const isolated = forkIsolatedEm(em)

  try {
    return await isolated.transactional(async (tx) => {
      await acquireAdvisoryLock(
        tx,
        `privacy_governance_op:${input.kind}:${input.tenantId.toLowerCase()}`,
      )
      const opRepo = tx.getRepository(PrivacyGovernanceOperation)
      const existing = await opRepo.findOne({
        tenantId: input.tenantId,
        kind: input.kind,
        status: { $in: [...PRIVACY_ACTIVE_OPERATION_STATUSES] },
      })
      if (existing) {
        return { created: false, operation: existing }
      }

      const operation = opRepo.create({
        id: crypto.randomUUID(),
        kind: input.kind,
        triggerSource: 'scheduled',
        tenantId: input.tenantId,
        actorUserId: null,
        actorIsApiKey: false,
        planId: null,
        planDigest: input.planDigest,
        status: 'queued',
        leaseId: null,
        leaseExpiresAt: null,
        attemptCount: 0,
        countsJson: input.initialCounts ?? {},
        unresolvedStoresJson: [],
        policySnapshotJson: input.policySnapshot,
        lastErrorCode: null,
        startedAt: null,
        completedAt: null,
        createdAt: now,
        updatedAt: now,
      })
      tx.persist(operation)
      await tx.flush()
      return { created: true, operation }
    })
  } catch (error) {
    if (getUniqueViolationConstraint(error) === PRIVACY_ACTIVE_OPERATION_UNIQUE_INDEX) {
      return { created: false, operation: null }
    }
    throw error
  }
}

export async function claimOperationLease(
  em: EntityManager,
  operationId: string,
  options: { now?: Date; leaseMs?: number } = {},
): Promise<{ claimed: true; leaseId: string; operation: PrivacyGovernanceOperation } | { claimed: false; operation: PrivacyGovernanceOperation | null }> {
  const now = options.now ?? new Date()
  const leaseMs = options.leaseMs ?? PRIVACY_OPERATION_LEASE_MS
  const isolated = forkIsolatedEm(em)

  return isolated.transactional(async (tx) => {
    await acquireAdvisoryLock(tx, `privacy_governance_lease:${operationId.toLowerCase()}`)
    const repo = tx.getRepository(PrivacyGovernanceOperation)
    const op = await repo.findOne({ id: operationId })
    if (!op) return { claimed: false, operation: null }

    const leaseExpired =
      op.status === 'running'
      && (!op.leaseExpiresAt || op.leaseExpiresAt.getTime() <= now.getTime())
    if (op.status !== 'queued' && !leaseExpired) {
      return { claimed: false, operation: op }
    }

    const leaseId = crypto.randomUUID()
    op.status = 'running'
    op.leaseId = leaseId
    op.leaseExpiresAt = new Date(now.getTime() + leaseMs)
    op.attemptCount = (op.attemptCount ?? 0) + 1
    op.startedAt = op.startedAt ?? now
    op.updatedAt = now
    tx.persist(op)
    await tx.flush()
    return { claimed: true, leaseId, operation: op }
  })
}

export async function renewOperationLease(
  em: EntityManager,
  operationId: string,
  leaseId: string,
  update: {
    countsJson?: Record<string, unknown>
    unresolvedStoresJson?: PrivacyUnresolvedStore[]
    policySnapshotJson?: Record<string, unknown> | null
    lastErrorCode?: string | null
    now?: Date
    leaseMs?: number
  } = {},
): Promise<boolean> {
  const now = update.now ?? new Date()
  const leaseMs = update.leaseMs ?? PRIVACY_OPERATION_LEASE_MS
  const isolated = forkIsolatedEm(em)

  return isolated.transactional(async (tx) => {
    await acquireAdvisoryLock(tx, `privacy_governance_lease:${operationId.toLowerCase()}`)
    const repo = tx.getRepository(PrivacyGovernanceOperation)
    const op = await repo.findOne({ id: operationId, leaseId, status: 'running' })
    if (!op) return false

    op.leaseExpiresAt = new Date(now.getTime() + leaseMs)
    if (update.countsJson !== undefined) op.countsJson = update.countsJson
    if (update.unresolvedStoresJson !== undefined) op.unresolvedStoresJson = update.unresolvedStoresJson
    if (update.policySnapshotJson !== undefined) op.policySnapshotJson = update.policySnapshotJson
    if (update.lastErrorCode !== undefined) op.lastErrorCode = update.lastErrorCode
    op.updatedAt = now
    tx.persist(op)
    await tx.flush()
    return true
  })
}

export async function finalizeOperation(
  em: EntityManager,
  operationId: string,
  leaseId: string,
  outcome: {
    status: 'completed' | 'incomplete' | 'failed'
    countsJson: Record<string, unknown>
    unresolvedStoresJson: PrivacyUnresolvedStore[]
    lastErrorCode?: string | null
    now?: Date
  },
): Promise<PrivacyGovernanceOperation | null> {
  const now = outcome.now ?? new Date()
  const isolated = forkIsolatedEm(em)

  return isolated.transactional(async (tx) => {
    await acquireAdvisoryLock(tx, `privacy_governance_lease:${operationId.toLowerCase()}`)
    const repo = tx.getRepository(PrivacyGovernanceOperation)
    const op = await repo.findOne({ id: operationId, leaseId, status: 'running' })
    if (!op) return null

    op.status = outcome.status
    op.leaseId = null
    op.leaseExpiresAt = null
    op.countsJson = outcome.countsJson
    op.unresolvedStoresJson = outcome.unresolvedStoresJson
    op.lastErrorCode = outcome.lastErrorCode ?? null
    if (outcome.status === 'completed') {
      op.completedAt = now
    }
    op.updatedAt = now
    tx.persist(op)
    await tx.flush()
    return op
  })
}

export async function findOperationById(
  em: EntityManager,
  operationId: string,
): Promise<PrivacyGovernanceOperation | null> {
  return forkIsolatedEm(em).getRepository(PrivacyGovernanceOperation).findOne({ id: operationId })
}

export async function listReclaimableOperations(
  em: EntityManager,
  kind: PrivacyOperationKind,
  options: { now?: Date; limit?: number } = {},
): Promise<PrivacyGovernanceOperation[]> {
  const now = options.now ?? new Date()
  const limit = options.limit ?? 50
  const repo = forkIsolatedEm(em).getRepository(PrivacyGovernanceOperation)
  return repo.find(
    {
      kind,
      $or: [
        { status: 'queued' },
        { status: 'running', leaseExpiresAt: null },
        { status: 'running', leaseExpiresAt: { $lte: now } },
      ],
    },
    { orderBy: { createdAt: 'asc' }, limit },
  )
}

export async function expireStalePlans(
  em: EntityManager,
  now: Date = new Date(),
  limit: number = 200,
): Promise<number> {
  const isolated = forkIsolatedEm(em)
  return isolated.transactional(async (tx) => {
    const repo = tx.getRepository(PrivacyGovernancePlan)
    const stale = await repo.find(
      {
        status: 'active',
        expiresAt: { $lte: now },
      },
      { orderBy: { expiresAt: 'asc' }, limit },
    )
    if (stale.length === 0) return 0
    for (const plan of stale) {
      plan.status = 'expired'
      plan.updatedAt = now
      tx.persist(plan)
    }
    await tx.flush()
    return stale.length
  })
}

export function serializeOperationStatus(op: PrivacyGovernanceOperation): PrivacyOperationStatusView {
  return {
    operationId: op.id,
    kind: op.kind,
    tenantId: op.tenantId,
    status: op.status,
    triggerSource: op.triggerSource,
    planDigest: op.planDigest,
    counts: op.countsJson ?? {},
    unresolvedStores: Array.isArray(op.unresolvedStoresJson)
      ? (op.unresolvedStoresJson as PrivacyUnresolvedStore[])
      : [],
    lastErrorCode: op.lastErrorCode ?? null,
    attemptCount: op.attemptCount ?? 0,
    startedAt: op.startedAt ? op.startedAt.toISOString() : null,
    completedAt: op.completedAt ? op.completedAt.toISOString() : null,
    createdAt: op.createdAt.toISOString(),
    updatedAt: op.updatedAt.toISOString(),
  }
}
