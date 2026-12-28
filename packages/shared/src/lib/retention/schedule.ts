import { createHash } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/core'
import { getPrivacyDeclarations, type PrivacyModuleDeclaration } from '../../modules/privacy'
import { getEnabledModuleIds, hasEnabledModulesRegistry } from '../../security/enabledModulesRegistry'
import { getModules } from '../modules/registry'
import { RETENTION_PRUNE_QUEUE } from './prune'

export const DEFAULT_RETENTION_SCHEDULE_CRON = '0 3 * * *'
export const DEFAULT_RETENTION_SCHEDULE_TIMEZONE = 'UTC'

/**
 * System-scoped cron schedule registration payload sent to `schedulerService.register(...)`.
 *
 * Intentionally omits `isEnabled`: `SchedulerService.register()` defaults newly created
 * rows to enabled (`true`) and preserves an administrator's disabled state (`false`) on
 * subsequent upserts.
 */
export interface RetentionScheduleRegistration {
  id: string
  name: string
  description?: string
  scopeType: 'system'
  scheduleType: 'cron'
  scheduleValue: string
  timezone: string
  targetType: 'queue'
  targetQueue: string
  targetPayload: Record<string, unknown>
  sourceType: 'module'
  sourceModule: string
}

/**
 * Optional transaction seam forwarded verbatim to `schedulerService.register(registration, options)`
 * (used by upgrade actions so DB writes commit atomically before BullMQ sync).
 */
export interface RetentionScheduleTransactionOptions {
  em?: EntityManager
  afterCommit?: (callback: () => Promise<void>) => void
}

export interface RetentionSchedulerServiceLike {
  register: (
    registration: RetentionScheduleRegistration,
    options?: RetentionScheduleTransactionOptions,
  ) => Promise<void>
}

export interface RetentionScheduleContainer {
  hasRegistration?: (name: string) => boolean
  resolve: <T = unknown>(name: string) => T
}

export interface RegisterRetentionScheduleOptions {
  /** Owning module id recorded as `sourceModule` (and `targetPayload.module` on the shared queue). */
  moduleId: string
  /** Target queue name. Defaults to `'retention-prune'`. */
  queue?: string
  /**
   * Stable schedule key hashed with SHA-256 into a deterministic UUID.
   * Defaults to `${moduleId}:retention-prune` for the shared queue or
   * `${moduleId}:${queue}` for dedicated queues.
   */
  key?: string
  /** Human-readable name displayed in the scheduler UI. */
  name?: string
  /** Optional description displayed in the scheduler UI. */
  description?: string
  /** Cron expression (UTC by default). Defaults to `'0 3 * * *'`. */
  cron?: string
  /** IANA timezone for cron evaluation. Defaults to `'UTC'`. */
  timezone?: string
  /**
   * Override target payload. Defaults to `{ module: moduleId }` for the shared
   * `retention-prune` queue and `{}` for dedicated existing queues.
   */
  targetPayload?: Record<string, unknown>
}

export interface RegisterRetentionScheduleResult {
  registered: boolean
  scheduleId: string
  key: string
  queue: string
  reason?: 'scheduler_unavailable'
}

/**
 * Produces a deterministic UUID string (`8-4-4-4-12`) from a stable schedule key
 * using SHA-256, matching the platform's existing `stableScheduleUuid` convention.
 */
export function stableScheduleUuid(stableKey: string): string {
  const normalized = stableKey.trim()
  if (!normalized) {
    throw new Error('[internal] stableScheduleUuid requires a non-empty key')
  }
  const hex = createHash('sha256').update(normalized).digest('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

/**
 * Produces a deterministic RFC 9562 v5-bit UUID string (`8-4-4-4-12`) from a stable
 * schedule key using SHA-256 (version nibble `5`, variant bits `10xx`), matching the
 * existing `gateway-tpay` and `checkout` schedule UUID convention.
 */
export function stableScheduleUuidV5(stableKey: string): string {
  const normalized = stableKey.trim()
  if (!normalized) {
    throw new Error('[internal] stableScheduleUuidV5 requires a non-empty key')
  }
  const bytes = createHash('sha256').update(normalized).digest().subarray(0, 16)
  bytes[6] = (bytes[6] & 0x0f) | 0x50
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = Buffer.from(bytes).toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

function resolveScheduleKey(moduleId: string, queue: string, key?: string): string {
  if (key !== undefined) {
    const trimmed = key.trim()
    if (!trimmed) {
      throw new Error('[internal] registerRetentionSchedule key must be non-empty when provided')
    }
    return trimmed
  }
  return queue === RETENTION_PRUNE_QUEUE
    ? `${moduleId}:retention-prune`
    : `${moduleId}:${queue}`
}

/**
 * Pure builder for a module's system-scoped operational retention schedule registration.
 *
 * Uses a daily UTC cron (`0 3 * * *`) rather than a `24h` interval so repeated
 * `seedDefaults` calls for new tenants never push `nextRunAt` forward, and omits
 * `isEnabled` so administrator disable toggles are preserved across re-registrations.
 */
export function buildRetentionScheduleRegistration(
  options: RegisterRetentionScheduleOptions,
): RetentionScheduleRegistration {
  const moduleId = options.moduleId.trim()
  if (!moduleId) {
    throw new Error('[internal] registerRetentionSchedule requires a non-empty moduleId')
  }
  const queue = (options.queue ?? RETENTION_PRUNE_QUEUE).trim()
  if (!queue) {
    throw new Error('[internal] registerRetentionSchedule requires a non-empty queue')
  }
  const key = resolveScheduleKey(moduleId, queue, options.key)
  const cron = (options.cron ?? DEFAULT_RETENTION_SCHEDULE_CRON).trim()
  if (!cron) {
    throw new Error('[internal] registerRetentionSchedule requires a non-empty cron expression')
  }
  const timezone = (options.timezone ?? DEFAULT_RETENTION_SCHEDULE_TIMEZONE).trim()
  if (!timezone) {
    throw new Error('[internal] registerRetentionSchedule requires a non-empty timezone')
  }

  const name = options.name?.trim() || `${moduleId} operational retention prune`
  const description = options.description?.trim()
  const targetPayload = options.targetPayload !== undefined
    ? { ...options.targetPayload }
    : queue === RETENTION_PRUNE_QUEUE
      ? { module: moduleId }
      : {}

  const registration: RetentionScheduleRegistration = {
    id: stableScheduleUuid(key),
    name,
    scopeType: 'system',
    scheduleType: 'cron',
    scheduleValue: cron,
    timezone,
    targetType: 'queue',
    targetQueue: queue,
    targetPayload,
    sourceType: 'module',
    sourceModule: moduleId,
  }

  if (description) {
    registration.description = description
  }

  return registration
}

/**
 * Registers a system-scoped operational retention cron schedule with `schedulerService`.
 *
 * Resolves `schedulerService` only when `container.hasRegistration('schedulerService')`
 * returns `true`; without the scheduler module installed, returns `{ registered: false }`
 * without touching the container.
 */
export async function registerRetentionSchedule(
  container: RetentionScheduleContainer | null | undefined,
  options: RegisterRetentionScheduleOptions,
  registrationOptions?: RetentionScheduleTransactionOptions,
): Promise<RegisterRetentionScheduleResult> {
  const registration = buildRetentionScheduleRegistration(options)
  const key = resolveScheduleKey(
    options.moduleId.trim(),
    registration.targetQueue,
    options.key,
  )

  if (!container || typeof container.hasRegistration !== 'function' || !container.hasRegistration('schedulerService')) {
    return {
      registered: false,
      scheduleId: registration.id,
      key,
      queue: registration.targetQueue,
      reason: 'scheduler_unavailable',
    }
  }

  const schedulerService = container.resolve<RetentionSchedulerServiceLike | null | undefined>('schedulerService')
  if (!schedulerService || typeof schedulerService.register !== 'function') {
    return {
      registered: false,
      scheduleId: registration.id,
      key,
      queue: registration.targetQueue,
      reason: 'scheduler_unavailable',
    }
  }

  if (registrationOptions) {
    await schedulerService.register(registration, registrationOptions)
  } else {
    await schedulerService.register(registration)
  }

  return {
    registered: true,
    scheduleId: registration.id,
    key,
    queue: registration.targetQueue,
  }
}

export type RetentionScheduleModuleSource = {
  id: string
  privacy?: PrivacyModuleDeclaration
}

export interface RegisterDeclaredRetentionSchedulesOptions extends RetentionScheduleTransactionOptions {
  modules?: ReadonlyArray<RetentionScheduleModuleSource>
  enabledModuleIds?: Iterable<string>
}

export interface RegisterDeclaredRetentionSchedulesResult {
  registered: RegisterRetentionScheduleResult[]
  skippedModules: string[]
  unavailable: RegisterRetentionScheduleResult[]
}

export async function registerModuleRetentionSchedules(
  container: RetentionScheduleContainer | null | undefined,
  moduleId: string,
  declaration: Pick<PrivacyModuleDeclaration, 'operationalRetention'>,
  options?: RetentionScheduleTransactionOptions,
): Promise<RegisterRetentionScheduleResult[]> {
  const results: RegisterRetentionScheduleResult[] = []
  for (const schedule of declaration.operationalRetention ?? []) {
    results.push(await registerRetentionSchedule(container, { ...schedule, moduleId }, options))
  }
  return results
}

export async function registerDeclaredRetentionSchedules(
  container: RetentionScheduleContainer | null | undefined,
  options?: RegisterDeclaredRetentionSchedulesOptions,
): Promise<RegisterDeclaredRetentionSchedulesResult> {
  const modules = options?.modules ?? getModules()
  const enabledIds = options?.enabledModuleIds
    ?? (hasEnabledModulesRegistry() ? getEnabledModuleIds() : undefined)
  const enabledSet = enabledIds === undefined ? undefined : new Set(enabledIds)
  const skippedModules: string[] = []
  const enabledModules = modules.filter(({ id }) => {
    if (!enabledSet || enabledSet.has(id)) return true
    skippedModules.push(id)
    return false
  })
  const { em, afterCommit } = options ?? {}
  const txOptions = em || afterCommit
    ? { ...(em ? { em } : {}), ...(afterCommit ? { afterCommit } : {}) }
    : undefined
  const registered: RegisterRetentionScheduleResult[] = []
  const unavailable: RegisterRetentionScheduleResult[] = []

  for (const declaration of getPrivacyDeclarations(enabledModules)) {
    const results = await registerModuleRetentionSchedules(
      container,
      declaration.moduleId,
      declaration,
      txOptions,
    )
    for (const result of results) {
      (result.registered ? registered : unavailable).push(result)
    }
  }

  return { registered, skippedModules, unavailable }
}
