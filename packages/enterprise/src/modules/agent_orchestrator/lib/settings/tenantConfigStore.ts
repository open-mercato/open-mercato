import type { AwilixContainer } from 'awilix'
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

const MODULE_CONFIGS_SCOPED_UNIQUE_CONSTRAINT = 'module_configs_scoped_unique'

const atomicBeforeSnapshot = Symbol('tenantConfigAtomicBefore')

type ScopedRecordLike = {
  value: unknown
  updatedAt: string
}

type ScopedMutationDecision =
  | { action: 'write'; value: unknown }
  | { action: 'noop' }

type ScopedMutationOutcome = {
  before: ScopedRecordLike | null
  after: ScopedRecordLike | null
}

type ModuleConfigStoreServiceLike = {
  getScopedRecordFresh?(
    moduleId: string,
    name: string,
    scope?: { tenantId?: string | null; organizationId?: string | null },
  ): Promise<ScopedRecordLike | null>
  mutateScopedRecord?(
    moduleId: string,
    name: string,
    scope: { tenantId?: string | null; organizationId?: string | null } | undefined,
    mutator: (current: ScopedRecordLike | null) => Promise<ScopedMutationDecision> | ScopedMutationDecision,
  ): Promise<ScopedMutationOutcome>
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
  request?: Request | Headers | null
} & (
  | { value: unknown; computeValue?: undefined }
  | {
      value?: undefined
      /**
       * Builds the value to write from the tenant row read under the lock, after
       * the optimistic-lock check passed. Throwing rolls the write back.
       */
      computeValue: (current: TenantConfigRowSnapshot | null) => Promise<unknown>
    }
)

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
  /** Projects the stored value before it is compared with `after` (e.g. redacting secrets). */
  projectCurrent?: (value: unknown) => unknown
  /** Builds the value to restore from `before` and the stored value (e.g. keeping live secrets). */
  restoreBefore?: (before: unknown, currentValue: unknown) => unknown
}

function resolveConfigStore(container: AwilixContainer): Required<ModuleConfigStoreServiceLike> {
  try {
    const service = container.resolve('moduleConfigService') as ModuleConfigStoreServiceLike | null | undefined
    if (
      service &&
      typeof service.getScopedRecordFresh === 'function' &&
      typeof service.mutateScopedRecord === 'function'
    ) {
      return service as Required<ModuleConfigStoreServiceLike>
    }
  } catch {
    // fall through to 503
  }
  throw new CrudHttpError(503, { error: '[internal] module configuration store is unavailable' })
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
 * Reads the tenant's own `ModuleConfig` row directly from Postgres through
 * `moduleConfigService` (bypassing any per-process cache and never falling back
 * to the global instance row).
 */
export async function readTenantConfigRow(
  container: AwilixContainer,
  key: TenantConfigKey,
): Promise<TenantConfigRowSnapshot | null> {
  const service = resolveConfigStore(container)
  const record = await service.getScopedRecordFresh(key.moduleId, key.name, { tenantId: key.tenantId })
  if (!record) return null
  return { value: record.value ?? null, updatedAt: record.updatedAt }
}

async function readWinnerUpdatedAt(
  service: Required<ModuleConfigStoreServiceLike>,
  key: TenantConfigKey,
): Promise<string | null> {
  try {
    const record = await service.getScopedRecordFresh(key.moduleId, key.name, { tenantId: key.tenantId })
    return record ? record.updatedAt : null
  } catch {
    return null
  }
}

/**
 * Atomically enforces optimistic locking and writes a tenant-scoped
 * `ModuleConfig` row through `moduleConfigService.mutateScopedRecord`, which
 * serializes access per `(moduleId, name, tenantId)` using a transaction-scoped
 * advisory lock and `FOR UPDATE` row lock and invalidates the tenant cache key
 * after commit.
 *
 * Covers both existing-row updates and first-save inserts (including the
 * reserved not-yet-saved version token).
 */
export async function writeTenantConfigAtomically(
  input: WriteTenantConfigAtomicallyInput,
): Promise<WriteTenantConfigAtomicallyResult> {
  const { container, moduleId, name, tenantId, resourceKind, request } = input
  const service = resolveConfigStore(container)
  const expectedHeader = readOptimisticLockExpected(request ?? null)
  const lockEnabled = isResourceLockEnabled(
    parseOptimisticLockEnv(process.env[OPTIMISTIC_LOCK_ENV_VAR]),
    resourceKind,
  )

  const runMutation = () =>
    service.mutateScopedRecord(moduleId, name, { tenantId }, async (existing) => {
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
      const nextValue = input.computeValue
        ? await input.computeValue(existing ? { value: existing.value ?? null, updatedAt: existing.updatedAt } : null)
        : input.value
      return { action: 'write', value: nextValue ?? null }
    })

  let outcome: ScopedMutationOutcome
  try {
    outcome = await runMutation()
  } catch (error) {
    if (!isScopedConfigUniqueViolation(error)) throw error
    if (lockEnabled && expectedHeader !== null) {
      const winnerUpdatedAt = await readWinnerUpdatedAt(service, { moduleId, name, tenantId })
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
    throw error
  }

  if (!outcome.after) {
    throw new CrudHttpError(503, { error: '[internal] module configuration store is unavailable' })
  }
  return {
    before: outcome.before?.value ?? null,
    updatedAt: outcome.after.updatedAt,
  }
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
  const projectCurrent = input.projectCurrent ?? ((value: unknown) => value)
  const service = resolveConfigStore(container)

  await service.mutateScopedRecord(moduleId, name, { tenantId }, async (current) => {
    const rawAfterUpdatedAt =
      typeof afterUpdatedAt === 'string' && afterUpdatedAt.trim().length > 0
        ? afterUpdatedAt.trim()
        : null
    const expectedUpdatedAt = rawAfterUpdatedAt !== null ? normalizeIsoToken(rawAfterUpdatedAt) : null
    const currentUpdatedAt = current ? current.updatedAt : null

    const createConflict = (): CrudHttpError => {
      const expectedToken = expectedUpdatedAt ?? OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION
      const currentToken = currentUpdatedAt ?? expectedToken
      recordCrudConflict('optimistic_lock', resourceKind, 'command')
      return new CrudHttpError(409, buildOptimisticLockConflictBody(currentToken, expectedToken))
    }

    if (!current) throw createConflict()
    if (rawAfterUpdatedAt !== null && expectedUpdatedAt === null) throw createConflict()
    if (expectedUpdatedAt !== null && currentUpdatedAt !== expectedUpdatedAt) throw createConflict()
    if (after === undefined && expectedUpdatedAt === null) throw createConflict()
    if (after !== undefined && !canonicalJsonEqual(projectCurrent(current.value ?? null) ?? null, after)) throw createConflict()

    const restored = input.restoreBefore ? input.restoreBefore(before ?? null, current.value ?? null) : before
    return { action: 'write', value: restored ?? null }
  })
}
