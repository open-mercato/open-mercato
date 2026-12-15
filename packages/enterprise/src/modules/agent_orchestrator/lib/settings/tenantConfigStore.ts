import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import { ModuleConfig } from '@open-mercato/core/modules/configs/data/entities'
import { recordCrudConflict } from '@open-mercato/shared/lib/crud/conflict-metrics'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import {
  isResourceLockEnabled,
  normalizeIsoToken,
  parseOptimisticLockEnv,
} from '@open-mercato/shared/lib/crud/optimistic-lock'
import {
  buildOptimisticLockConflictBody,
  enforceCommandOptimisticLockWithGuards,
  enforceRecordGoneIsConflict,
  optimisticLockConflictFromUniqueViolation,
  readOptimisticLockExpected,
} from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import {
  OPTIMISTIC_LOCK_ENV_VAR,
  OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION,
} from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { getUniqueViolationConstraint, isUniqueViolation } from '@open-mercato/shared/lib/db/pg-errors'

const ADVISORY_LOCK_SQL = 'select pg_advisory_xact_lock(hashtextextended(?::text, 0))'
const MODULE_CONFIGS_SCOPED_UNIQUE_CONSTRAINT = 'module_configs_scoped_unique'

const atomicBeforeSnapshot = Symbol('tenantConfigAtomicBefore')

type ModuleConfigInvalidator = {
  invalidate?(moduleId: string, name?: string, scope?: { tenantId?: string | null }): Promise<void>
}

export type TenantConfigKey = {
  moduleId: string
  name: string
  tenantId: string
}

export type TenantConfigRowSnapshot = {
  value: unknown
  updatedAt: string
}

export type WriteTenantConfigAtomicallyInput = TenantConfigKey & {
  container: AwilixContainer
  resourceKind: string
  value: unknown
  request?: Request | Headers | null
}

export type WriteTenantConfigAtomicallyResult = {
  before: unknown
  updatedAt: string
}

export type UndoTenantConfigAtomicallyInput = TenantConfigKey & {
  container: AwilixContainer
  resourceKind: string
  before: unknown
  after: unknown
  afterUpdatedAt?: string | null
}

function advisoryLockKey(moduleId: string, name: string, tenantId: string): string {
  return `module-config:${moduleId}:${name}:${tenantId}`
}

function resolveEntityManager(container: AwilixContainer): EntityManager {
  try {
    const em = container.resolve('em') as EntityManager | null | undefined
    if (em && typeof em.transactional === 'function') return em
  } catch {
    // fall through to 503
  }
  throw new CrudHttpError(503, { error: '[internal] module configuration store is unavailable' })
}

function forkIsolatedEm(em: EntityManager): EntityManager {
  if (typeof (em as { fork?: unknown }).fork === 'function') {
    return em.fork({
      clear: true,
      freshEventManager: true,
      useContext: false,
    }) as EntityManager
  }
  return em
}

async function invalidateModuleConfigCache(
  container: AwilixContainer,
  moduleId: string,
  name: string,
  tenantId: string,
): Promise<void> {
  try {
    const service = container.resolve('moduleConfigService') as ModuleConfigInvalidator | null | undefined
    await service?.invalidate?.(moduleId, name, { tenantId })
  } catch {
    // Cache service is optional in isolated unit containers.
  }
}

function nextMonotonicUpdatedAt(previous: Date, now: Date): Date {
  return new Date(Math.max(now.getTime(), previous.getTime() + 1))
}

function isScopedConfigUniqueViolation(error: unknown): boolean {
  if (!isUniqueViolation(error)) return false
  const constraint = getUniqueViolationConstraint(error)
  return constraint === null || constraint === MODULE_CONFIGS_SCOPED_UNIQUE_CONSTRAINT
}

function normalizeJsonValue(value: unknown): unknown {
  if (value === null || value === undefined) return null
  if (typeof value === 'boolean' || typeof value === 'number' || typeof value === 'string') return value
  if (Array.isArray(value)) return value.map(normalizeJsonValue)
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {}
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entryValue]) => entryValue !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
    for (const [key, entryValue] of entries) {
      out[key] = normalizeJsonValue(entryValue)
    }
    return out
  }
  return value
}

function canonicalJsonEqual(left: unknown, right: unknown): boolean {
  return JSON.stringify(normalizeJsonValue(left)) === JSON.stringify(normalizeJsonValue(right))
}

/**
 * Attach the `before` snapshot captured inside the locked write transaction to
 * a command result without changing its enumerable shape or wire serialization.
 */
export function attachTenantConfigBeforeSnapshot<T extends object>(result: T, before: unknown): T {
  return Object.defineProperty(result, atomicBeforeSnapshot, { value: before })
}

export function readTenantConfigBeforeSnapshot(
  result: unknown,
): { found: true; before: unknown } | { found: false } {
  if (result && typeof result === 'object' && atomicBeforeSnapshot in result) {
    return { found: true, before: (result as Record<symbol, unknown>)[atomicBeforeSnapshot] }
  }
  return { found: false }
}

/**
 * Reads the tenant's own `ModuleConfig` row directly from Postgres (bypassing
 * any per-process cache and never falling back to the global instance row).
 */
export async function readTenantConfigRow(
  container: AwilixContainer,
  key: TenantConfigKey,
): Promise<TenantConfigRowSnapshot | null> {
  const em = forkIsolatedEm(resolveEntityManager(container))
  const row = await em.findOne(
    ModuleConfig,
    { moduleId: key.moduleId, name: key.name, tenantId: key.tenantId },
    { refresh: true },
  )
  if (!row) return null
  return { value: row.valueJson ?? null, updatedAt: row.updatedAt.toISOString() }
}

async function readWinnerUpdatedAt(em: EntityManager, key: TenantConfigKey): Promise<string | null> {
  try {
    const freshEm = forkIsolatedEm(em)
    const row = await freshEm.findOne(
      ModuleConfig,
      { moduleId: key.moduleId, name: key.name, tenantId: key.tenantId },
      { refresh: true },
    )
    return row ? row.updatedAt.toISOString() : null
  } catch {
    return null
  }
}

/**
 * Atomically enforces optimistic locking and writes a tenant-scoped
 * `ModuleConfig` row inside a single transaction serialized by a per-key
 * transaction-scoped advisory lock and `FOR UPDATE` row lock.
 *
 * Covers both existing-row updates and first-save inserts (including the
 * reserved not-yet-saved version token). Invalidates `moduleConfigService`
 * cache after commit so readers immediately observe the new row.
 */
export async function writeTenantConfigAtomically(
  input: WriteTenantConfigAtomicallyInput,
): Promise<WriteTenantConfigAtomicallyResult> {
  const { container, moduleId, name, tenantId, resourceKind, value, request } = input
  const em = resolveEntityManager(container)
  const expectedHeader = readOptimisticLockExpected(request ?? null)
  const lockEnabled = isResourceLockEnabled(
    parseOptimisticLockEnv(process.env[OPTIMISTIC_LOCK_ENV_VAR]),
    resourceKind,
  )

  const runAttempt = async (): Promise<WriteTenantConfigAtomicallyResult> => {
    const freshEm = forkIsolatedEm(em)
    return freshEm.transactional(async (tx) => {
      await tx.execute(ADVISORY_LOCK_SQL, [advisoryLockKey(moduleId, name, tenantId)])
      const existing = await tx.findOne(
        ModuleConfig,
        { moduleId, name, tenantId },
        { refresh: true, lockMode: LockMode.PESSIMISTIC_WRITE },
      )

      if (existing) {
        await enforceCommandOptimisticLockWithGuards(container, {
          resourceKind,
          resourceId: tenantId,
          current: existing.updatedAt,
          request: request ?? null,
        })
      } else {
        enforceRecordGoneIsConflict({
          resourceKind,
          resourceId: tenantId,
          request: request ?? null,
        })
      }

      const before = existing ? (existing.valueJson ?? null) : null
      const now = new Date()
      let saved: ModuleConfig
      if (existing) {
        existing.valueJson = value ?? null
        existing.organizationId = null
        existing.updatedAt = nextMonotonicUpdatedAt(existing.updatedAt, now)
        saved = existing
      } else {
        saved = tx.create(ModuleConfig, {
          moduleId,
          name,
          valueJson: value ?? null,
          tenantId,
          organizationId: null,
          createdAt: now,
          updatedAt: now,
        })
        tx.persist(saved)
      }
      await tx.flush()
      return { before, updatedAt: saved.updatedAt.toISOString() }
    })
  }

  let committed: WriteTenantConfigAtomicallyResult
  try {
    committed = await runAttempt()
  } catch (error) {
    if (!isScopedConfigUniqueViolation(error)) throw error
    if (lockEnabled && expectedHeader !== null) {
      const winnerUpdatedAt = await readWinnerUpdatedAt(em, { moduleId, name, tenantId })
      const constraintName = getUniqueViolationConstraint(error)
        ? MODULE_CONFIGS_SCOPED_UNIQUE_CONSTRAINT
        : undefined
      const conflict = optimisticLockConflictFromUniqueViolation(error, {
        expected: expectedHeader,
        current: winnerUpdatedAt,
        constraintName,
        resourceKind,
      })
      if (conflict) throw conflict
    }
    committed = await runAttempt()
  }

  await invalidateModuleConfigCache(container, moduleId, name, tenantId)
  return committed
}

/**
 * Atomically restores `before` on a tenant-scoped `ModuleConfig` row only if
 * the stored row still matches the command's recorded `after` state and
 * `afterUpdatedAt` version. Refuses with a structured 409 conflict when a
 * subsequent save or deletion changed the row, so undoing an older command
 * never silently overwrites newer settings.
 */
export async function undoTenantConfigAtomically(input: UndoTenantConfigAtomicallyInput): Promise<void> {
  const { container, moduleId, name, tenantId, resourceKind, before, after, afterUpdatedAt } = input
  const em = resolveEntityManager(container)
  const freshEm = forkIsolatedEm(em)

  await freshEm.transactional(async (tx) => {
    await tx.execute(ADVISORY_LOCK_SQL, [advisoryLockKey(moduleId, name, tenantId)])
    const current = await tx.findOne(
      ModuleConfig,
      { moduleId, name, tenantId },
      { refresh: true, lockMode: LockMode.PESSIMISTIC_WRITE },
    )

    const expectedUpdatedAt =
      typeof afterUpdatedAt === 'string' && afterUpdatedAt.trim().length > 0
        ? normalizeIsoToken(afterUpdatedAt.trim())
        : null
    const currentUpdatedAt = current ? current.updatedAt.toISOString() : null

    const createConflict = (): CrudHttpError => {
      const expectedToken = expectedUpdatedAt ?? OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION
      const currentToken = currentUpdatedAt ?? expectedToken
      recordCrudConflict('optimistic_lock', resourceKind, 'command')
      return new CrudHttpError(409, buildOptimisticLockConflictBody(currentToken, expectedToken))
    }

    if (!current) throw createConflict()
    if (expectedUpdatedAt !== null && currentUpdatedAt !== expectedUpdatedAt) throw createConflict()
    if (after === undefined && expectedUpdatedAt === null) throw createConflict()
    if (after !== undefined && !canonicalJsonEqual(current.valueJson ?? null, after)) throw createConflict()

    const now = new Date()
    current.valueJson = before ?? null
    current.organizationId = null
    current.updatedAt = nextMonotonicUpdatedAt(current.updatedAt, now)
    await tx.flush()
  })

  await invalidateModuleConfigCache(container, moduleId, name, tenantId)
}
