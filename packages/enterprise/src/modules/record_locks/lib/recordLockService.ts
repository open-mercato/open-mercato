import { organizationEventScope } from '@open-mercato/shared/lib/events/organization-scope'
import { randomUUID } from 'crypto'
import { UniqueConstraintViolationException, type FilterQuery } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { type Kysely, sql } from 'kysely'
import type { AwilixContainer } from 'awilix'
import type { ModuleConfigService } from '@open-mercato/core/modules/configs/lib/module-config-service'
import { ModuleConfig } from '@open-mercato/core/modules/configs/data/entities'
import { API_KEY_ACTOR_PREFIX } from '@open-mercato/core/modules/audit_logs/lib/actorSubject'
import type {
  ActionLogHistoryService,
  ActionLogService,
  AuditHistoryEntry,
  AuditHistoryOrganizationScope,
} from '@open-mercato/core/modules/audit_logs/services/actionLogService'
import type { OrganizationScope } from '@open-mercato/shared/lib/auth/principal-service'
import { canonicalizeResourceTag } from '@open-mercato/shared/lib/crud/cache'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { getRequestScopeContainer } from '@open-mercato/shared/lib/di/request-scope'
import { defaultLocale } from '@open-mercato/shared/lib/i18n/config'
import { getCachedDictionary } from '@open-mercato/shared/lib/i18n/dictionary-cache'
import { createFallbackTranslator } from '@open-mercato/shared/lib/i18n/translate'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { emitRecordLocksEvent } from '../events'
import {
  RecordLock,
  RecordLockConflict,
  type RecordLockStatus,
  type RecordLockReleaseReason,
  type RecordLockConflictResolution,
  type RecordLockConflictStatus,
} from '../data/entities'
import {
  recordLockMutationHeaderSchema,
  type RecordLockMutationHeaders,
  type RecordLockReleaseInput as RecordLockReleasePayloadInput,
  type RecordLockSettingsInput,
} from '../data/validators'
import {
  DEFAULT_RECORD_LOCK_SETTINGS,
  RECORD_LOCKS_MODULE_ID,
  RECORD_LOCKS_SETTINGS_NAME,
  isRecordLockingEnabledForResource,
  normalizeRecordLockSettings,
  type RecordLockSettings,
  type RecordLockStrategy,
} from './config'
import { isRecordValue, valuesEqual } from './conflictValues'
import { canReadRecordLockTarget, filterRecordLockTargetReaders, projectRecordLockNotificationChanges, type RecordLockNotificationChanges, type RecordLockReadAccessFactory } from './recordReadAccess'

const ACTIVE_LOCK_STATUS: RecordLockStatus = 'active'
const ACTIVE_SCOPE_UNIQUE_CONSTRAINTS = new Set([
  'record_locks_active_scope_org_unique',
  'record_locks_active_scope_tenant_unique',
  'record_locks_active_scope_user_org_unique',
  'record_locks_active_scope_user_tenant_unique',
])
const LOCK_CONTENTION_EVENT_TTL_MS = 15_000
const PARTICIPANT_REJOIN_AFTER_SAVE_SUPPRESS_MS = 20_000
const LOCK_CONTENTION_EVENT_MAX_ENTRIES = 2_000
const lockContentionEventThrottle = new Map<string, number>()
const LOCK_CLEANUP_INTERVAL_MS = 5 * 60 * 1000
const LOCK_RETENTION_MS = 3 * 24 * 60 * 60 * 1000
const RESOLVED_CONFLICT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000
const PENDING_CONFLICT_RETENTION_MS = 24 * 60 * 60 * 1000
const LOCK_CLEANUP_STATE_TTL_MS = 24 * 60 * 60 * 1000
const LOCK_CLEANUP_STATE_MAX_ENTRIES = 2_000
const lockCleanupStateByTenant = new Map<string, { lastRunAt: number; inFlight: boolean; lastSeenAt: number }>()

export type RecordLockScope = {
  tenantId: string
  organizationId?: string | null
  userId: string
}

export type RecordLockResource = {
  resourceKind: string
  resourceId: string
}

type RecordLockAuditScope = Pick<RecordLockScope, 'tenantId' | 'organizationId'>
  & RecordLockResource
  & { organizationScope?: OrganizationScope | null }

export type RecordLockAcquireInput = RecordLockScope & RecordLockAuditScope & {
  lockedByIp?: string | null
}

export type RecordLockHeartbeatInput = RecordLockScope & RecordLockResource & {
  token: string
}

export type RecordLockReleaseInput = RecordLockScope & RecordLockResource & {
  token?: string
  reason?: Exclude<RecordLockReleaseReason, 'expired' | 'force'>
} & Pick<RecordLockReleasePayloadInput, 'conflictId' | 'resolution'>

export type RecordLockForceReleaseInput = RecordLockScope & RecordLockResource & {
  reason?: string | null
}

export type RecordLockMutationValidationInput = RecordLockScope & RecordLockAuditScope & {
  method: 'PUT' | 'DELETE'
  headers: Partial<RecordLockMutationHeaders>
  mutationPayload?: Record<string, unknown> | null
}

export type RecordLockConflictChange = {
  field: string
  displayValue: unknown
  baseValue: unknown
  incomingValue: unknown
  mineValue: unknown
}

export type RecordLockConflictPayload = {
  id: string
  resourceKind: string
  resourceId: string
  baseActionLogId: string | null
  incomingActionLogId: string | null
  allowIncomingOverride: boolean
  canOverrideIncoming: boolean
  resolutionOptions: Array<'accept_mine'>
  changes: RecordLockConflictChange[]
}

export type RecordLockView = {
  id: string
  resourceKind: string
  resourceId: string
  token: string | null
  strategy: RecordLockStrategy
  status: RecordLockStatus
  lockedByUserId: string
  lockedByIp: string | null
  baseActionLogId: string | null
  lockedAt: string
  lastHeartbeatAt: string
  expiresAt: string
  participants: RecordLockParticipantView[]
  activeParticipantCount: number
}

export type RecordLockParticipantView = {
  userId: string
  lockedByIp: string | null
  lockedAt: string
  lastHeartbeatAt: string
  expiresAt: string
}

export type RecordLockAcquireResult = {
  ok: true
  enabled: boolean
  resourceEnabled: boolean
  strategy: RecordLockStrategy
  allowForceUnlock: boolean
  heartbeatSeconds: number
  acquired: boolean
  latestActionLogId: string | null
  lock: RecordLockView | null
}

export type RecordLockAcquireFailure = Omit<RecordLockValidationFailure, 'status' | 'code'> & {
  status: RecordLockValidationFailure['status'] | 404 | 429
  code: RecordLockValidationFailure['code'] | 'record_lock_quota_exceeded' | 'record_not_found'
  allowForceUnlock: boolean
}

export type RecordLockHeartbeatResult = {
  ok: true
  expiresAt: string | null
}

export type RecordLockReleaseResult = {
  ok: true
  released: boolean
  conflictResolved: boolean
}

export type RecordLockForceReleaseResult = {
  ok: true
  released: boolean
  lock: RecordLockView | null
  code?: 'record_not_found'
}

export type RecordLockValidationSuccess = {
  ok: true
  enabled: boolean
  resourceEnabled: boolean
  strategy: RecordLockStrategy
  shouldReleaseOnSuccess: boolean
  lock: RecordLockView | null
  latestActionLogId: string | null
}

export type RecordLockValidationFailure = {
  ok: false
  status: 409 | 423
  error: string
  code: 'record_lock_conflict' | 'record_locked'
  lock: RecordLockView | null
  conflict?: RecordLockConflictPayload
}

export type RecordLockValidationResult = RecordLockValidationSuccess | RecordLockValidationFailure

export type RecordLockServiceDeps = {
  em: EntityManager
  moduleConfigService?: ModuleConfigService | null
  actionLogService?: ActionLogService | null
  resolveAuditHistory?: () => ActionLogHistoryService | undefined
  rbacService?: RbacService | null
  resolveRecordAccess?: RecordLockReadAccessFactory
}

export class RecordLockHistoryUnavailableError extends CrudHttpError {
  constructor() {
    const translate = createFallbackTranslator(getCachedDictionary(defaultLocale) ?? {})
    super(503, { error: translate('api.errors.internal', 'Internal server error') })
  }
}

function reportHistoryLookupFailure() {
  getTelemetryRuntime()?.reportError(new Error('[internal] Record lock audit history lookup failed'), {
    module: 'record_locks',
    code: 'record_locks.audit_history_lookup_failed',
  })
}

export type ParsedRecordLockHeaders = Partial<RecordLockMutationHeaders>

export type RecordLockSettingsRecord = {
  settings: RecordLockSettings
  updatedAt: string | null
}

export type SaveRecordLockSettingsOptions = {
  assertCurrent?: (currentUpdatedAt: string | null) => void
}

function readAuditTimestampMs(value: unknown): number {
  if (value instanceof Date) return value.getTime()
  return typeof value === 'string' ? Date.parse(value) : Number.NaN
}

function normalizeDate(value: Date): string {
  return value.toISOString()
}

function trimToNull(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length ? trimmed : null
}

function normalizeScopeOrganization(value: string | null | undefined): string | null {
  const trimmed = trimToNull(value)
  return trimmed ?? null
}

function shouldEmitLockContentionEvent(input: {
  tenantId: string
  organizationId?: string | null
  resourceKind: string
  resourceId: string
  lockedByUserId: string
  attemptedByUserId: string
}): boolean {
  if (process.env.NODE_ENV === 'test') return true
  const now = Date.now()
  const key = [
    input.tenantId,
    normalizeScopeOrganization(input.organizationId) ?? 'global',
    input.resourceKind,
    input.resourceId,
    input.lockedByUserId,
    input.attemptedByUserId,
  ].join('|')

  const lastEmittedAt = lockContentionEventThrottle.get(key)
  if (typeof lastEmittedAt === 'number' && now - lastEmittedAt < LOCK_CONTENTION_EVENT_TTL_MS) {
    return false
  }

  lockContentionEventThrottle.set(key, now)

  for (const [cachedKey, cachedAt] of lockContentionEventThrottle.entries()) {
    if (now - cachedAt > LOCK_CONTENTION_EVENT_TTL_MS) {
      lockContentionEventThrottle.delete(cachedKey)
    }
  }
  if (lockContentionEventThrottle.size > LOCK_CONTENTION_EVENT_MAX_ENTRIES) {
    const oldest = Array.from(lockContentionEventThrottle.entries())
      .sort((left, right) => left[1] - right[1])
      .slice(0, lockContentionEventThrottle.size - LOCK_CONTENTION_EVENT_MAX_ENTRIES)
    for (const [staleKey] of oldest) lockContentionEventThrottle.delete(staleKey)
  }

  return true
}

function isActiveLockScopeUniqueViolation(error: unknown): boolean {
  if (error instanceof UniqueConstraintViolationException) {
    const errorWithConstraint = error as unknown as { constraint?: unknown }
    const constraint = typeof errorWithConstraint.constraint === 'string'
      ? errorWithConstraint.constraint
      : null
    if (constraint && ACTIVE_SCOPE_UNIQUE_CONSTRAINTS.has(constraint)) return true
  }
  if (!error || typeof error !== 'object') return false
  const code = (error as { code?: unknown }).code
  if (code !== '23505') return false
  const message = typeof (error as { message?: unknown }).message === 'string'
    ? (error as { message: string }).message.toLowerCase()
    : ''
  for (const constraint of ACTIVE_SCOPE_UNIQUE_CONSTRAINTS) {
    if (message.includes(constraint)) return true
  }
  return false
}

function getKysely(em: EntityManager): Kysely<any> {
  return (em as unknown as { getKysely: () => Kysely<any> }).getKysely()
}

const SKIPPED_CONFLICT_FIELDS = new Set([
  'updatedAt',
  'updated_at',
  'createdAt',
  'created_at',
  'deletedAt',
  'deleted_at',
])

function shouldSkipConflictField(path: string): boolean {
  if (!path.trim().length) return true
  if (SKIPPED_CONFLICT_FIELDS.has(path)) return true
  const segments = path.split('.').filter((segment) => segment.length > 0)
  if (!segments.length) return true
  return SKIPPED_CONFLICT_FIELDS.has(segments[segments.length - 1] ?? '')
}

const MISSING_CONFLICT_VALUE = Symbol('record_lock_conflict_missing_value')

function readPathValue(source: unknown, path: string, allowClearedParent = false): unknown | typeof MISSING_CONFLICT_VALUE {
  if (!path.trim().length || !isRecordValue(source)) return MISSING_CONFLICT_VALUE
  if (Object.prototype.hasOwnProperty.call(source, path)) return source[path]

  const segments = path.split('.').filter((segment) => segment.length > 0)
  if (!segments.length) return MISSING_CONFLICT_VALUE

  let current: unknown = source
  for (const segment of segments) {
    if (!isRecordValue(current)) return allowClearedParent && current === null ? null : MISSING_CONFLICT_VALUE
    if (!Object.prototype.hasOwnProperty.call(current, segment)) return MISSING_CONFLICT_VALUE
    current = current[segment]
  }
  return current
}

function buildPathVariants(path: string): string[] {
  const trimmed = path.trim()
  if (!trimmed.length) return []

  const segments = trimmed.split('.').filter((segment) => segment.length > 0)
  if (segments.length <= 1) return [trimmed]

  const variants = new Set<string>([trimmed])
  for (let index = 1; index < segments.length; index += 1) {
    variants.add(segments.slice(index).join('.'))
  }
  return Array.from(variants)
}

function readPathValueLoose(source: unknown, path: string): unknown | typeof MISSING_CONFLICT_VALUE {
  const variants = buildPathVariants(path)
  for (const variant of variants) {
    const value = readPathValue(source, variant)
    if (value !== MISSING_CONFLICT_VALUE) return value
  }
  return MISSING_CONFLICT_VALUE
}

function normalizeConflictValue(value: unknown): unknown {
  return value === undefined ? null : value
}

function formatNotificationValue(value: unknown): string {
  if (value === null || value === undefined) return '-'
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (value instanceof Date) return value.toISOString()
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

function formatChangedFieldLabel(rawField: string): string {
  const trimmedField = rawField.trim()
  const withoutNamespace = trimmedField.includes('::') ? (trimmedField.split('::').pop() ?? trimmedField) : trimmedField
  const withoutPrefix = withoutNamespace.includes('.') ? (withoutNamespace.split('.').pop() ?? withoutNamespace) : withoutNamespace
  const words = withoutPrefix
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[._-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ')
    .filter(Boolean)

  if (!words.length) return trimmedField
  return words
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ')
}

export function readRecordLockHeaders(headers: Headers): ParsedRecordLockHeaders {
  const raw = {
    resourceKind: trimToNull(headers.get('x-om-record-lock-kind')) ?? undefined,
    resourceId: trimToNull(headers.get('x-om-record-lock-resource-id')) ?? undefined,
    token: trimToNull(headers.get('x-om-record-lock-token')) ?? undefined,
    baseLogId: trimToNull(headers.get('x-om-record-lock-base-log-id')) ?? undefined,
    resolution: trimToNull(headers.get('x-om-record-lock-resolution')) ?? undefined,
    conflictId: trimToNull(headers.get('x-om-record-lock-conflict-id')) ?? undefined,
  }

  const parsed = recordLockMutationHeaderSchema.partial().safeParse(raw)
  if (!parsed.success) return {}
  return parsed.data
}

export class RecordLockService {
  private readonly em: EntityManager

  private readonly moduleConfigService: ModuleConfigService | null

  private readonly resolveAuditHistory: () => ActionLogHistoryService | undefined

  private readonly rbacService: RbacService | null

  private readonly resolveRecordAccess: RecordLockReadAccessFactory | undefined

  constructor(deps: RecordLockServiceDeps) {
    this.resolveRecordAccess = deps.resolveRecordAccess
    this.em = deps.em
    this.moduleConfigService = deps.moduleConfigService ?? null
    this.resolveAuditHistory = deps.resolveAuditHistory ?? (() => {
      const provider = deps.actionLogService
      if (
        typeof provider?.findLatestResourceHistory === 'function'
        && typeof provider.findLatestActorHistory === 'function'
        && typeof provider.findResourceHistoryById === 'function'
      ) return provider

      const scope = getRequestScopeContainer() as Pick<AwilixContainer, 'hasRegistration' | 'resolve'> | null
      if (!scope?.hasRegistration?.('actionLogHistoryService')) return undefined
      return scope.resolve<ActionLogHistoryService>('actionLogHistoryService')
    })
    this.rbacService = deps.rbacService ?? null
  }

  async getSettings(tenantId?: string): Promise<RecordLockSettings> {
    if (!this.moduleConfigService) return DEFAULT_RECORD_LOCK_SETTINGS

    const value = await this.moduleConfigService.getValue<RecordLockSettings>(
      RECORD_LOCKS_MODULE_ID,
      RECORD_LOCKS_SETTINGS_NAME,
      { defaultValue: DEFAULT_RECORD_LOCK_SETTINGS, scope: { tenantId } },
    )

    return normalizeRecordLockSettings(value ?? DEFAULT_RECORD_LOCK_SETTINGS)
  }

  async getSettingsRecord(tenantId?: string): Promise<RecordLockSettingsRecord> {
    if (!this.moduleConfigService) return { settings: DEFAULT_RECORD_LOCK_SETTINGS, updatedAt: null }

    const record = await this.moduleConfigService.getRecord(
      RECORD_LOCKS_MODULE_ID,
      RECORD_LOCKS_SETTINGS_NAME,
      { tenantId },
    )
    return {
      settings: normalizeRecordLockSettings(record?.value ?? DEFAULT_RECORD_LOCK_SETTINGS),
      updatedAt: record?.updatedAt ?? null,
    }
  }

  async saveSettings(input: RecordLockSettingsInput, tenantId: string): Promise<RecordLockSettings> {
    const { settings } = await this.saveSettingsRecord(input, tenantId)
    return settings
  }

  async saveSettingsRecord(
    input: RecordLockSettingsInput,
    tenantId: string,
    options?: SaveRecordLockSettingsOptions,
  ): Promise<RecordLockSettingsRecord> {
    if (!tenantId?.trim()) throw new Error('[internal] Record-lock settings require a tenant')
    const settings = normalizeRecordLockSettings(input)
    if (!this.moduleConfigService) return { settings, updatedAt: null }
    if (options?.assertCurrent) {
      return this.saveSettingsRecordAtomically(settings, tenantId, options.assertCurrent)
    }

    const record = await this.moduleConfigService.setValue(
      RECORD_LOCKS_MODULE_ID,
      RECORD_LOCKS_SETTINGS_NAME,
      settings,
      { tenantId },
    )
    return { settings, updatedAt: record?.updatedAt ?? null }
  }

  private async saveSettingsRecordAtomically(
    settings: RecordLockSettings,
    tenantId: string,
    assertCurrent: (currentUpdatedAt: string | null) => void,
  ): Promise<RecordLockSettingsRecord> {
    const key = { moduleId: RECORD_LOCKS_MODULE_ID, name: RECORD_LOCKS_SETTINGS_NAME }
    const updatedAt = await this.em.transactional(async (tx) => {
      const lockKey = ['record_locks', 'settings', tenantId].join(':')
      await tx.execute('select pg_advisory_xact_lock(hashtext(?))', [lockKey])

      const tenantRow = await tx.findOne(ModuleConfig, { ...key, tenantId }, { refresh: true })
      const effectiveRow = tenantRow ?? await tx.findOne(ModuleConfig, { ...key, tenantId: null }, { refresh: true })
      assertCurrent(effectiveRow ? normalizeDate(effectiveRow.updatedAt) : null)

      const now = new Date()
      let saved: ModuleConfig
      if (tenantRow) {
        tenantRow.valueJson = settings
        tenantRow.organizationId = null
        tenantRow.updatedAt = now
        saved = tenantRow
      } else {
        saved = tx.create(ModuleConfig, {
          ...key,
          valueJson: settings,
          tenantId,
          organizationId: null,
          createdAt: now,
          updatedAt: now,
        })
        tx.persist(saved)
      }
      await tx.flush()
      return normalizeDate(saved.updatedAt)
    })
    await this.moduleConfigService?.invalidate(RECORD_LOCKS_MODULE_ID, RECORD_LOCKS_SETTINGS_NAME, { tenantId })
    return { settings, updatedAt }
  }

  /**
   * Command-guard `resolveExpected` seam (Phase 0 / S1). Derives the expected
   * version token the OSS command floor compares against the record's current
   * server-side `updated_at`.
   *
   * The compare is server-authoritative: the command handler already loaded the
   * record from the DB and passes its `updated_at` as `current`, so a stale
   * write is detected from the version header alone — NEVER requiring a client
   * record-lock token (H2). When record_locks is not enabled for the resource
   * (settings off), this returns the header token unchanged so the floor still
   * runs (pure floor behavior). The richer pessimistic/action-log conflict
   * detection runs through `validateMutation` at the CRUD layer.
   */
  async resolveExpectedVersion(input: {
    resourceKind: string
    expectedFromHeader: string | null
  }): Promise<string | null> {
    // Enabled or not, the server-authoritative floor compares the header token
    // against the DB `updated_at`, so resolution is unconditionally the header
    // value. Gating (record_locks settings) only changes whether the richer
    // CRUD-layer conflict enrichment runs in `validateMutation` — it never
    // affects the version floor here.
    return input.expectedFromHeader
  }

  async acquire(input: RecordLockAcquireInput): Promise<RecordLockAcquireResult | RecordLockAcquireFailure> {
    if (!await this.canReadTarget(input)) {
      return {
        ok: false,
        status: 404,
        error: 'record_locks.errors.not_found',
        code: 'record_not_found',
        lock: null,
        allowForceUnlock: false,
      }
    }

    this.scheduleCleanup(input.tenantId)
    const settings = await this.getSettings(input.tenantId)
    const resourceEnabled = isRecordLockingEnabledForResource(settings, input.resourceKind)

    if (!resourceEnabled) {
      const latest = await this.findLatestActionLogForGuard(input, false)
      return {
        ok: true,
        enabled: settings.enabled,
        resourceEnabled: false,
        strategy: settings.strategy,
        allowForceUnlock: settings.allowForceUnlock,
        heartbeatSeconds: settings.heartbeatSeconds,
        acquired: false,
        latestActionLogId: latest?.id ?? null,
        lock: null,
      }
    }

    const now = new Date()
    let activeLocks = await this.findActiveLocks(input, now)
    const ownedActiveLock = activeLocks.find((lock) => lock.lockedByUserId === input.userId) ?? null
    const competingActiveLock = activeLocks.find((lock) => lock.lockedByUserId !== input.userId) ?? null

    if (settings.strategy === 'pessimistic' && !ownedActiveLock && competingActiveLock) {
      const lockView = this.toLockView(competingActiveLock, false, activeLocks)
      if (shouldEmitLockContentionEvent({
        tenantId: competingActiveLock.tenantId,
        organizationId: competingActiveLock.organizationId,
        resourceKind: competingActiveLock.resourceKind,
        resourceId: competingActiveLock.resourceId,
        lockedByUserId: competingActiveLock.lockedByUserId,
        attemptedByUserId: input.userId,
      })) {
        await emitRecordLocksEvent('record_locks.lock.contended', {
          lockId: competingActiveLock.id,
          resourceKind: competingActiveLock.resourceKind,
          resourceId: competingActiveLock.resourceId,
          tenantId: competingActiveLock.tenantId,
          organizationId: competingActiveLock.organizationId,
          lockedByUserId: competingActiveLock.lockedByUserId,
          attemptedByUserId: input.userId,
        }, organizationEventScope(competingActiveLock))
      }
      return {
        ok: false,
        status: 423,
        error: 'Record is currently locked by another user',
        code: 'record_locked',
        allowForceUnlock: settings.allowForceUnlock,
        lock: lockView,
      }
    }

    const latest = await this.findLatestActionLogForGuard(input, !ownedActiveLock)

    if (ownedActiveLock) {
      ownedActiveLock.strategy = settings.strategy
      ownedActiveLock.lockedByIp = input.lockedByIp ?? ownedActiveLock.lockedByIp ?? null
      ownedActiveLock.lastHeartbeatAt = now
      ownedActiveLock.expiresAt = new Date(now.getTime() + settings.timeoutSeconds * 1000)
      if (latest?.id && ownedActiveLock.baseActionLogId !== latest.id && latest.actorUserId === input.userId) {
        const recentlySavedByOwner = await this.hasRecentSavedRelease({
          tenantId: input.tenantId,
          organizationId: ownedActiveLock.organizationId ?? null,
          userId: input.userId,
          resourceKind: input.resourceKind,
          resourceId: input.resourceId,
          now,
          exactOrganization: true,
        })
        if (recentlySavedByOwner) {
          ownedActiveLock.baseActionLogId = latest.id
        }
      }
      await this.em.flush()

      activeLocks = await this.findActiveLocks(input, now)
      return {
        ok: true,
        enabled: settings.enabled,
        resourceEnabled: true,
        strategy: settings.strategy,
        allowForceUnlock: settings.allowForceUnlock,
        heartbeatSeconds: settings.heartbeatSeconds,
        acquired: false,
        latestActionLogId: latest?.id ?? null,
        lock: this.toLockView(ownedActiveLock, true, activeLocks),
      }
    }

    let activeAfterAcquire: RecordLock[] = []
    let ownedAfterAcquire: RecordLock | null = null
    let createdNewLock = false
    try {
      const outcome = await this.em.transactional(async (tx) => {
        const writeEm = tx as EntityManager
        await this.lockUserQuotaScope(writeEm, input)

        const activeLocksInTransaction = await this.findActiveLocks(input, now, writeEm)
        const ownedLockInTransaction = activeLocksInTransaction.find((lock) => lock.lockedByUserId === input.userId) ?? null
        const competingLockInTransaction = activeLocksInTransaction.find((lock) => lock.lockedByUserId !== input.userId) ?? null

        if (settings.strategy === 'pessimistic' && !ownedLockInTransaction && competingLockInTransaction) {
          return {
            result: {
              ok: false,
              status: 423,
              error: 'Record is currently locked by another user',
              code: 'record_locked',
              allowForceUnlock: settings.allowForceUnlock,
              lock: this.toLockView(competingLockInTransaction, false, activeLocksInTransaction),
            } satisfies RecordLockAcquireFailure,
            contentionLock: competingLockInTransaction,
            createdNewLock: false,
            activeAfterAcquire: activeLocksInTransaction,
            ownedAfterAcquire: null,
          }
        }

        if (ownedLockInTransaction) {
          ownedLockInTransaction.strategy = settings.strategy
          ownedLockInTransaction.lockedByIp = input.lockedByIp ?? ownedLockInTransaction.lockedByIp ?? null
          ownedLockInTransaction.lastHeartbeatAt = now
          ownedLockInTransaction.expiresAt = new Date(now.getTime() + settings.timeoutSeconds * 1000)
          await writeEm.flush()

          const renewedActiveLocks = await this.findActiveLocks(input, now, writeEm)
          return {
            result: {
              ok: true,
              enabled: settings.enabled,
              resourceEnabled: true,
              strategy: settings.strategy,
              allowForceUnlock: settings.allowForceUnlock,
              heartbeatSeconds: settings.heartbeatSeconds,
              acquired: false,
              latestActionLogId: latest?.id ?? null,
              lock: this.toLockView(ownedLockInTransaction, true, renewedActiveLocks),
            } satisfies RecordLockAcquireResult,
            createdNewLock: false,
            activeAfterAcquire: renewedActiveLocks,
            ownedAfterAcquire: ownedLockInTransaction,
          }
        }

        const activeLocksForUser = await this.countActiveLocksForUser(input, now, writeEm)
        if (activeLocksForUser >= settings.maxActiveLocksPerUser) {
          return {
            result: {
              ok: false,
              status: 429,
              error: 'Active record lock limit reached',
              code: 'record_lock_quota_exceeded',
              allowForceUnlock: false,
              lock: null,
            } satisfies RecordLockAcquireFailure,
            createdNewLock: false,
            activeAfterAcquire: activeLocksInTransaction,
            ownedAfterAcquire: null,
          }
        }

        const lock = writeEm.create(RecordLock, {
          resourceKind: input.resourceKind,
          resourceId: input.resourceId,
          token: randomUUID(),
          strategy: settings.strategy,
          status: ACTIVE_LOCK_STATUS,
          lockedByUserId: input.userId,
          lockedByIp: input.lockedByIp ?? null,
          baseActionLogId: latest?.id ?? null,
          lockedAt: now,
          lastHeartbeatAt: now,
          expiresAt: new Date(now.getTime() + settings.timeoutSeconds * 1000),
          tenantId: input.tenantId,
          organizationId: normalizeScopeOrganization(input.organizationId),
        })

        writeEm.persist(lock)
        await writeEm.flush()

        const acquiredActiveLocks = await this.findActiveLocks(input, now, writeEm)
        const acquiredOwnedLock = acquiredActiveLocks.find((item) => item.lockedByUserId === input.userId)
          ?? await this.findOwnedActiveLock(input, writeEm)
          ?? lock
          ?? null

        if (!acquiredOwnedLock) {
          const fallbackLock = acquiredActiveLocks[0] ?? null
          return {
            result: {
              ok: true,
              enabled: settings.enabled,
              resourceEnabled: true,
              strategy: settings.strategy,
              allowForceUnlock: settings.allowForceUnlock,
              heartbeatSeconds: settings.heartbeatSeconds,
              acquired: false,
              latestActionLogId: latest?.id ?? null,
              lock: fallbackLock ? this.toLockView(fallbackLock, false, acquiredActiveLocks) : null,
            } satisfies RecordLockAcquireResult,
            createdNewLock: false,
            activeAfterAcquire: acquiredActiveLocks,
            ownedAfterAcquire: null,
          }
        }

        return {
          result: {
            ok: true,
            enabled: settings.enabled,
            resourceEnabled: true,
            strategy: settings.strategy,
            allowForceUnlock: settings.allowForceUnlock,
            heartbeatSeconds: settings.heartbeatSeconds,
            acquired: true,
            latestActionLogId: latest?.id ?? null,
            lock: this.toLockView(acquiredOwnedLock, true, acquiredActiveLocks),
          } satisfies RecordLockAcquireResult,
          createdNewLock: true,
          activeAfterAcquire: acquiredActiveLocks,
          ownedAfterAcquire: acquiredOwnedLock,
        }
      })

      if (outcome.contentionLock && shouldEmitLockContentionEvent({
        tenantId: outcome.contentionLock.tenantId,
        organizationId: outcome.contentionLock.organizationId,
        resourceKind: outcome.contentionLock.resourceKind,
        resourceId: outcome.contentionLock.resourceId,
        lockedByUserId: outcome.contentionLock.lockedByUserId,
        attemptedByUserId: input.userId,
      })) {
        await emitRecordLocksEvent('record_locks.lock.contended', {
          lockId: outcome.contentionLock.id,
          resourceKind: outcome.contentionLock.resourceKind,
          resourceId: outcome.contentionLock.resourceId,
          tenantId: outcome.contentionLock.tenantId,
          organizationId: outcome.contentionLock.organizationId,
          lockedByUserId: outcome.contentionLock.lockedByUserId,
          attemptedByUserId: input.userId,
        }, organizationEventScope(outcome.contentionLock))
      }

      activeAfterAcquire = outcome.activeAfterAcquire
      ownedAfterAcquire = outcome.ownedAfterAcquire
      createdNewLock = outcome.createdNewLock

      if (!outcome.result.ok || !createdNewLock) {
        return outcome.result
      }
    } catch (error) {
      if (!isActiveLockScopeUniqueViolation(error)) throw error
      const clear = (this.em as { clear?: () => void }).clear
      if (typeof clear === 'function') clear.call(this.em)
      const locksAfterCollision = await this.findActiveLocks(input, now)
      const competingAfterCollision = locksAfterCollision.find((item) => item.lockedByUserId !== input.userId) ?? null
      if (settings.strategy === 'pessimistic' && competingAfterCollision) {
        if (shouldEmitLockContentionEvent({
          tenantId: competingAfterCollision.tenantId,
          organizationId: competingAfterCollision.organizationId,
          resourceKind: competingAfterCollision.resourceKind,
          resourceId: competingAfterCollision.resourceId,
          lockedByUserId: competingAfterCollision.lockedByUserId,
          attemptedByUserId: input.userId,
        })) {
          await emitRecordLocksEvent('record_locks.lock.contended', {
            lockId: competingAfterCollision.id,
            resourceKind: competingAfterCollision.resourceKind,
            resourceId: competingAfterCollision.resourceId,
            tenantId: competingAfterCollision.tenantId,
            organizationId: competingAfterCollision.organizationId,
            lockedByUserId: competingAfterCollision.lockedByUserId,
            attemptedByUserId: input.userId,
          }, organizationEventScope(competingAfterCollision))
        }
        return {
          ok: false,
          status: 423,
          error: 'Record is currently locked by another user',
          code: 'record_locked',
          allowForceUnlock: settings.allowForceUnlock,
          lock: this.toLockView(competingAfterCollision, false, locksAfterCollision),
        }
      }
      const existingOwned = await this.findOwnedActiveLock(input)
      if (!existingOwned) throw error
      existingOwned.strategy = settings.strategy
      existingOwned.lockedByIp = input.lockedByIp ?? existingOwned.lockedByIp ?? null
      existingOwned.lastHeartbeatAt = now
      existingOwned.expiresAt = new Date(now.getTime() + settings.timeoutSeconds * 1000)
      await this.em.flush()
      activeAfterAcquire = await this.findActiveLocks(input, now)
      ownedAfterAcquire = existingOwned
      return {
        ok: true,
        enabled: settings.enabled,
        resourceEnabled: true,
        strategy: settings.strategy,
        allowForceUnlock: settings.allowForceUnlock,
        heartbeatSeconds: settings.heartbeatSeconds,
        acquired: false,
        latestActionLogId: latest?.id ?? null,
        lock: this.toLockView(existingOwned, true, activeAfterAcquire),
      }
    }

    if (createdNewLock && ownedAfterAcquire) {
      await emitRecordLocksEvent('record_locks.lock.acquired', {
        lockId: ownedAfterAcquire.id,
        resourceKind: ownedAfterAcquire.resourceKind,
        resourceId: ownedAfterAcquire.resourceId,
        tenantId: ownedAfterAcquire.tenantId,
        organizationId: ownedAfterAcquire.organizationId,
        lockedByUserId: ownedAfterAcquire.lockedByUserId,
        strategy: ownedAfterAcquire.strategy,
        baseActionLogId: ownedAfterAcquire.baseActionLogId,
        activeParticipantCount: activeAfterAcquire.length,
      }, organizationEventScope(ownedAfterAcquire))

      const recipientUserIds = activeAfterAcquire
        .filter((item) => item.lockedByUserId !== input.userId)
        .map((item) => item.lockedByUserId)
      const shouldSuppressJoinNotification = await this.hasRecentSavedRelease({
        tenantId: input.tenantId,
        organizationId: input.organizationId,
        userId: input.userId,
        resourceKind: input.resourceKind,
        resourceId: input.resourceId,
        now,
      })

      if (!shouldSuppressJoinNotification) {
        await emitRecordLocksEvent('record_locks.participant.joined', {
          lockId: ownedAfterAcquire.id,
          resourceKind: ownedAfterAcquire.resourceKind,
          resourceId: ownedAfterAcquire.resourceId,
          tenantId: ownedAfterAcquire.tenantId,
          organizationId: ownedAfterAcquire.organizationId,
          joinedUserId: input.userId,
          joinedIp: ownedAfterAcquire.lockedByIp ?? null,
          recipientUserIds,
          activeParticipantCount: activeAfterAcquire.length,
        }, organizationEventScope(ownedAfterAcquire))
      }
    }

    return {
      ok: true,
      enabled: settings.enabled,
      resourceEnabled: true,
      strategy: settings.strategy,
      allowForceUnlock: settings.allowForceUnlock,
      heartbeatSeconds: settings.heartbeatSeconds,
      acquired: createdNewLock,
      latestActionLogId: latest?.id ?? null,
      lock: ownedAfterAcquire ? this.toLockView(ownedAfterAcquire, true, activeAfterAcquire) : null,
    }
  }

  async heartbeat(input: RecordLockHeartbeatInput): Promise<RecordLockHeartbeatResult> {
    if (!await this.canReadTarget(input)) return { ok: true, expiresAt: null }

    const settings = await this.getSettings(input.tenantId)
    const resourceEnabled = isRecordLockingEnabledForResource(settings, input.resourceKind)
    if (!resourceEnabled) return { ok: true, expiresAt: null }

    const lock = await this.findOwnedLockByToken(input)
    if (!lock) return { ok: true, expiresAt: null }

    const now = new Date()
    if (lock.expiresAt <= now) {
      this.markLockReleased(lock, {
        status: 'expired',
        reason: 'expired',
        releasedByUserId: lock.lockedByUserId,
        now,
      })
      await this.em.flush()
      return { ok: true, expiresAt: null }
    }

    lock.lastHeartbeatAt = now
    lock.expiresAt = new Date(now.getTime() + settings.timeoutSeconds * 1000)
    await this.em.flush()
    return { ok: true, expiresAt: normalizeDate(lock.expiresAt) }
  }

  async release(input: RecordLockReleaseInput): Promise<RecordLockReleaseResult> {
    const settings = await this.getSettings(input.tenantId)
    const resourceEnabled = isRecordLockingEnabledForResource(settings, input.resourceKind)
    if (!resourceEnabled) return { ok: true, released: false, conflictResolved: false }

    let conflictResolved = false
    if (input.reason === 'conflict_resolved' && input.conflictId && input.resolution === 'accept_incoming') {
      const conflict = await this.findConflictById(input.conflictId, input)
      if (conflict && conflict.status === 'pending' && conflict.conflictActorUserId === input.userId) {
        await this.resolveConflict(conflict, input.resolution, input.userId)
        conflictResolved = true
      }
    }

    const lock = input.token
      ? await this.findOwnedLockByToken(input)
      : await this.findOwnedActiveLock(input)
    if (!lock) return { ok: true, released: false, conflictResolved }

    const now = new Date()
    this.markLockReleased(lock, {
      status: 'released',
      reason: input.reason ?? 'cancelled',
      releasedByUserId: input.userId,
      now,
    })
    await this.em.flush()

    await emitRecordLocksEvent('record_locks.lock.released', {
      lockId: lock.id,
      resourceKind: lock.resourceKind,
      resourceId: lock.resourceId,
      tenantId: lock.tenantId,
      organizationId: lock.organizationId,
      lockedByUserId: lock.lockedByUserId,
      releasedByUserId: input.userId,
      reason: lock.releaseReason,
    }, organizationEventScope(lock))

    if (lock.releaseReason === 'unmount') {
      const remainingActiveLocks = await this.findActiveLocks(input, now)
      const recipientUserIds = remainingActiveLocks
        .map((activeLock) => activeLock.lockedByUserId)
        .filter((userId) => userId !== lock.lockedByUserId)

      if (recipientUserIds.length) {
        await emitRecordLocksEvent('record_locks.participant.left', {
          lockId: lock.id,
          resourceKind: lock.resourceKind,
          resourceId: lock.resourceId,
          tenantId: lock.tenantId,
          organizationId: lock.organizationId,
          leftUserId: lock.lockedByUserId,
          reason: 'unmount',
          recipientUserIds,
          activeParticipantCount: remainingActiveLocks.length,
        }, organizationEventScope(lock))
      }
    }

    return { ok: true, released: true, conflictResolved }
  }

  async forceRelease(input: RecordLockForceReleaseInput): Promise<RecordLockForceReleaseResult> {
    if (!await this.canReadTarget(input)) {
      return { ok: true, released: false, lock: null, code: 'record_not_found' }
    }

    const settings = await this.getSettings(input.tenantId)
    const resourceEnabled = isRecordLockingEnabledForResource(settings, input.resourceKind)
    const canForceRelease = await this.canUserForceRelease(input, settings)
    if (!resourceEnabled || !settings.allowForceUnlock || !canForceRelease) {
      return { ok: true, released: false, lock: null }
    }

    const now = new Date()
    const activeLocks = this.sortLocksByJoinOrder(await this.findActiveLocks(input, now))
    const lock = activeLocks[0] ?? null
    if (!lock) return { ok: true, released: false, lock: null }

    this.markLockReleased(lock, {
      status: 'force_released',
      reason: 'force',
      releasedByUserId: input.userId,
      now,
    })
    await this.em.flush()

    await emitRecordLocksEvent('record_locks.lock.force_released', {
      lockId: lock.id,
      resourceKind: lock.resourceKind,
      resourceId: lock.resourceId,
      tenantId: lock.tenantId,
      organizationId: lock.organizationId,
      lockedByUserId: lock.lockedByUserId,
      releasedByUserId: input.userId,
      reason: input.reason ?? null,
    }, organizationEventScope(lock))

    const remainingLocks = this.sortLocksByJoinOrder(activeLocks.filter((item) => item.id !== lock.id))
    const nextInQueue = remainingLocks[0] ?? null
    return { ok: true, released: true, lock: nextInQueue ? this.toLockView(nextInQueue, false, remainingLocks) : null }
  }

  /**
   * Whether a "Keep my changes" retry may pass the OSS `updated_at` floor even
   * though it still carries the version the page loaded.
   *
   * The retry cannot send a fresh version (the host owns that header), so
   * without this the floor rejects every keep-mine save. It is allowed only for
   * a conflict this server raised for the requesting user on this record, when
   * the user may override incoming changes, and when nobody has written the
   * record since the conflict was shown. That last condition is checked twice:
   * the latest action log is still the incoming one, and the record's current
   * `updated_at` (as read by the floor) is no later than that incoming log. The
   * second check catches a write that left no action log (a worker or a direct
   * SQL update). A write without these headers, after a third change, or with
   * no readable current version keeps the floor's 409.
   */
  async canKeepMineOverrideStaleVersion(
    input: RecordLockMutationValidationInput,
    currentUpdatedAt: string | null,
  ): Promise<boolean> {
    const currentVersionMs = currentUpdatedAt ? Date.parse(currentUpdatedAt) : Number.NaN
    if (!Number.isFinite(currentVersionMs)) return false

    const settings = await this.getSettings(input.tenantId)
    if (!isRecordLockingEnabledForResource(settings, input.resourceKind)) return false

    const parsedHeaders = this.normalizeMutationHeaders(input.headers)
    const resolution = parsedHeaders.resolution
    if ((resolution !== 'accept_mine' && resolution !== 'merged') || !parsedHeaders.conflictId) return false

    const conflict = await this.findConflictById(parsedHeaders.conflictId, input)
    if (!conflict || conflict.conflictActorUserId !== input.userId || !conflict.incomingActionLogId) return false

    const resolvedByRequester = conflict.status !== 'pending'
      && conflict.resolution === resolution
      && conflict.resolvedByUserId === input.userId
    if (conflict.status !== 'pending' && !resolvedByRequester) return false

    if (!(await this.canUserOverrideIncoming(input, settings))) return false

    const latest = await this.findLatestActionLog(input)
    if (!latest || latest.id !== conflict.incomingActionLogId) return false
    const latestWriteMs = readAuditTimestampMs(latest.createdAt)
    if (!Number.isFinite(latestWriteMs)) return false
    return currentVersionMs <= latestWriteMs
  }

  async validateMutation(input: RecordLockMutationValidationInput): Promise<RecordLockValidationResult> {
    this.scheduleCleanup(input.tenantId)
    const settings = await this.getSettings(input.tenantId)
    const resourceEnabled = isRecordLockingEnabledForResource(settings, input.resourceKind)
    const canOverrideIncoming = await this.canUserOverrideIncoming(input, settings)

    if (!resourceEnabled) {
      return {
        ok: true,
        enabled: settings.enabled,
        resourceEnabled: false,
        strategy: settings.strategy,
        shouldReleaseOnSuccess: false,
        lock: null,
        latestActionLogId: null,
      }
    }

    const parsedHeaders = this.normalizeMutationHeaders(input.headers)
    const canonicalHeaderKind = parsedHeaders.resourceKind ? canonicalizeResourceTag(parsedHeaders.resourceKind) : null
    const aliasInput: RecordLockMutationValidationInput =
      parsedHeaders.resourceKind
      && parsedHeaders.resourceKind !== input.resourceKind
      && canonicalHeaderKind !== null
      && canonicalHeaderKind === canonicalizeResourceTag(input.resourceKind)
        ? { ...input, resourceKind: parsedHeaders.resourceKind }
        : input
    const keepMineResolution = parsedHeaders.resolution === 'accept_mine' || parsedHeaders.resolution === 'merged'
      ? parsedHeaders.resolution
      : null
    const hasKeepMineIntent = keepMineResolution !== null
    const now = new Date()
    let activeLocks = await this.findActiveLocks(input, now)
    let lockScope: RecordLockMutationValidationInput = input
    if (!activeLocks.length && aliasInput !== input) {
      const aliasLocks = await this.findActiveLocks(aliasInput, now)
      if (aliasLocks.length) {
        activeLocks = aliasLocks
        lockScope = aliasInput
      }
    }
    const ownedActiveLock = activeLocks.find((lock) => lock.lockedByUserId === input.userId) ?? null
    const competingLock = activeLocks.find((lock) => lock.lockedByUserId !== input.userId) ?? null
    const shouldReleaseOnSuccess = Boolean(
      ownedActiveLock
      && (!parsedHeaders.token || ownedActiveLock.token === parsedHeaders.token),
    )

    if (settings.strategy === 'pessimistic') {
      if (competingLock && !ownedActiveLock) {
        return {
          ok: false,
          status: 423,
          error: 'Record is currently locked by another user',
          code: 'record_locked',
          lock: this.toLockView(competingLock, false, activeLocks),
        }
      }

      if (ownedActiveLock) {
        if (parsedHeaders.token && ownedActiveLock.token !== parsedHeaders.token) {
          return {
            ok: false,
            status: 423,
            error: 'Valid lock token is required for this mutation',
            code: 'record_locked',
            lock: this.toLockView(ownedActiveLock, false, activeLocks),
          }
        }
      }

      const latest = await this.findLatestActionLogForGuard(input, false)
      return {
        ok: true,
        enabled: settings.enabled,
        resourceEnabled: true,
        strategy: settings.strategy,
        shouldReleaseOnSuccess,
        lock: ownedActiveLock ? this.toLockView(ownedActiveLock, false, activeLocks) : null,
        latestActionLogId: latest?.id ?? null,
      }
    }

    let existingConflict = parsedHeaders.conflictId
      ? await this.findConflictById(parsedHeaders.conflictId, input)
      : null
    if (!existingConflict && parsedHeaders.conflictId && aliasInput !== input) {
      existingConflict = await this.findConflictById(parsedHeaders.conflictId, aliasInput)
    }

    if (existingConflict) {
      const canResolveExistingConflict = existingConflict.status === 'pending'
        && existingConflict.conflictActorUserId === input.userId

      if (parsedHeaders.resolution === 'accept_mine' || parsedHeaders.resolution === 'merged') {
        const isAlreadyResolvedByRequester = existingConflict.conflictActorUserId === input.userId
          && existingConflict.status !== 'pending'
          && existingConflict.resolution === parsedHeaders.resolution

        if (!canResolveExistingConflict && !isAlreadyResolvedByRequester) {
          return {
            ok: false,
            status: 409,
            error: 'Record conflict requires resolution before saving',
            code: 'record_lock_conflict',
            lock: ownedActiveLock ? this.toLockView(ownedActiveLock, false, activeLocks) : null,
            conflict: await this.toConflictPayload(existingConflict, input.mutationPayload ?? null, settings.allowIncomingOverride, canOverrideIncoming, input),
          }
        }
        if (!canOverrideIncoming) {
          return {
            ok: false,
            status: 409,
            error: 'Record conflict requires resolution before saving',
            code: 'record_lock_conflict',
            lock: ownedActiveLock ? this.toLockView(ownedActiveLock, false, activeLocks) : null,
            conflict: await this.toConflictPayload(existingConflict, input.mutationPayload ?? null, settings.allowIncomingOverride, canOverrideIncoming, input),
          }
        }
        if (canResolveExistingConflict) {
          await this.resolveConflict(existingConflict, parsedHeaders.resolution, input.userId)
        }
      } else {
        return {
          ok: false,
          status: 409,
          error: 'Record conflict requires resolution before saving',
          code: 'record_lock_conflict',
          lock: ownedActiveLock ? this.toLockView(ownedActiveLock, false, activeLocks) : null,
          conflict: await this.toConflictPayload(existingConflict, input.mutationPayload ?? null, settings.allowIncomingOverride, canOverrideIncoming, input),
        }
      }
    }

    const baseActionLogId = parsedHeaders.baseLogId ?? ownedActiveLock?.baseActionLogId ?? null
    const requiresHistory = !existingConflict && Boolean(baseActionLogId || ownedActiveLock)
    let latest = await this.findLatestActionLogForGuard(input, requiresHistory && aliasInput === input)
    let auditScope: RecordLockMutationValidationInput = input
    if (!latest && aliasInput !== input) {
      latest = await this.findLatestActionLogForGuard(aliasInput, requiresHistory)
      if (latest) auditScope = aliasInput
    }
    const conflictScope = auditScope !== input ? auditScope : lockScope
    if (!existingConflict) {
      const hasConflictingBaseLog = Boolean(
        latest?.id
        && baseActionLogId
        && latest.id !== baseActionLogId
      )
      const hasConflictingWriteAfterLockStart = Boolean(
        latest?.id
        && !baseActionLogId
        && ownedActiveLock
        && latest.createdAt instanceof Date
        && ownedActiveLock.lockedAt instanceof Date
        && latest.createdAt.getTime() > ownedActiveLock.lockedAt.getTime()
        && latest.actorUserId !== input.userId
      )
      const isConflictingWrite = hasConflictingBaseLog || hasConflictingWriteAfterLockStart

      if (isConflictingWrite) {
        if (keepMineResolution && canOverrideIncoming) {
          const autoResolvedConflict = await this.createConflict({
            scope: conflictScope,
            baseActionLogId,
            incomingActionLogId: latest?.id ?? null,
            conflictActorUserId: input.userId,
            incomingActorUserId: latest?.actorUserId ?? null,
          })
          await this.resolveConflict(autoResolvedConflict, keepMineResolution, input.userId)

          return {
            ok: true,
            enabled: settings.enabled,
            resourceEnabled: true,
            strategy: settings.strategy,
            shouldReleaseOnSuccess,
            lock: ownedActiveLock ? this.toLockView(ownedActiveLock, false, activeLocks) : null,
            latestActionLogId: latest?.id ?? null,
          }
        }

        const conflict = await this.createConflict({
          scope: conflictScope,
          baseActionLogId,
          incomingActionLogId: latest?.id ?? null,
          conflictActorUserId: input.userId,
          incomingActorUserId: latest?.actorUserId ?? null,
        })

        return {
          ok: false,
          status: 409,
          error: 'Record conflict detected',
          code: 'record_lock_conflict',
          lock: ownedActiveLock ? this.toLockView(ownedActiveLock, false, activeLocks) : null,
          conflict: await this.toConflictPayload(conflict, input.mutationPayload ?? null, settings.allowIncomingOverride, canOverrideIncoming, input),
        }
      }
    }

    return {
      ok: true,
      enabled: settings.enabled,
      resourceEnabled: true,
      strategy: settings.strategy,
      shouldReleaseOnSuccess,
      lock: ownedActiveLock ? this.toLockView(ownedActiveLock, false, activeLocks) : null,
      latestActionLogId: latest?.id ?? null,
    }
  }

  async releaseAfterMutation(input: RecordLockReleaseInput): Promise<void> {
    if (input.userId.startsWith(API_KEY_ACTOR_PREFIX)) return
    const releaseResult = await this.release({
      ...input,
      reason: input.reason ?? 'saved',
    })
    if (!releaseResult.released && input.token) {
      await this.release({
        ...input,
        token: undefined,
        reason: input.reason ?? 'saved',
      })
    }
  }

  canReadTarget(input: RecordLockScope & RecordLockResource): Promise<boolean> {
    return canReadRecordLockTarget(this.em, this.rbacService, input, this.resolveRecordAccess)
  }

  filterTargetReaders(input: Omit<RecordLockScope, 'userId'> & RecordLockResource, userIds: readonly string[]): Promise<string[]> {
    return filterRecordLockTargetReaders(this.em, this.rbacService, input, userIds, this.resolveRecordAccess)
  }

  projectTargetNotificationChanges(
    input: Omit<RecordLockScope, 'userId'> & RecordLockResource,
    userIds: readonly string[],
    changes: RecordLockNotificationChanges,
  ): Promise<Map<string, RecordLockNotificationChanges>> {
    return projectRecordLockNotificationChanges(this.em, input, userIds, changes, this.resolveRecordAccess)
  }

  async emitIncomingChangesNotificationAfterMutation(input: RecordLockScope & RecordLockAuditScope & {
    method: 'PUT' | 'DELETE'
  }): Promise<void> {
    if (input.method !== 'PUT') return
    const settings = await this.getSettings(input.tenantId)
    if (!settings.notifyOnConflict || !isRecordLockingEnabledForResource(settings, input.resourceKind)) return

    const now = new Date()
    let activeLocks = await this.findActiveLocks(input, now)
    if (!activeLocks.length) {
      const fallbackWhere: FilterQuery<RecordLock> = {
        tenantId: input.tenantId,
        deletedAt: null,
        resourceKind: input.resourceKind,
        resourceId: input.resourceId,
        status: ACTIVE_LOCK_STATUS,
      }
      const fallbackLocks = await this.em.find(RecordLock, fallbackWhere, { orderBy: { updatedAt: 'desc' } })
      activeLocks = Array.isArray(fallbackLocks) ? fallbackLocks : []
    }

    const recipientUserIds = new Set<string>()
    const candidateOrganizationIds = new Set<string | null>([null])
    for (const lock of activeLocks) {
      if (lock.lockedByUserId !== input.userId) {
        recipientUserIds.add(lock.lockedByUserId)
        candidateOrganizationIds.add(lock.organizationId)
      }
    }
    if (!recipientUserIds.size) {
      const fallbackWindowMs = Math.max((settings.timeoutSeconds ?? 300) * 1000, 60_000)
      const fallbackSince = new Date(now.getTime() - fallbackWindowMs)
      const recentLocks = await this.em.find(RecordLock, {
        tenantId: input.tenantId,
        deletedAt: null,
        resourceKind: input.resourceKind,
        resourceId: input.resourceId,
        updatedAt: { $gte: fallbackSince },
      }, { orderBy: { updatedAt: 'desc' }, limit: 50 })

      for (const lock of (Array.isArray(recentLocks) ? recentLocks : [])) {
        if (lock.lockedByUserId !== input.userId) {
          recipientUserIds.add(lock.lockedByUserId)
          candidateOrganizationIds.add(lock.organizationId)
        }
      }
    }
    if (!recipientUserIds.size) return

    const latest = await this.findLatestActionLog(input)
    const actorLog = latest?.actorUserId === input.userId
      ? latest
      : await this.findLatestActionLogByActor(input, input.userId)
    const incomingLog = actorLog ?? latest
    let organizationId = normalizeScopeOrganization(input.organizationId)
    if (incomingLog && input.organizationId === null && input.organizationScope) {
      const auditOrganizationId = await this.findIncomingChangesOrganization(input, incomingLog.id, candidateOrganizationIds)
      if (auditOrganizationId === undefined) return
      organizationId = auditOrganizationId
    }
    const notificationScope = { ...input, organizationId }
    const authorizedRecipients = await this.filterTargetReaders(notificationScope, [...recipientUserIds])
    if (!authorizedRecipients.length) return

    const changedFields = incomingLog
      ? this.summarizeChangedFieldsFromActionLog(incomingLog)
      : ''
    const changedRows = this.buildIncomingChangeRowsFromActionLog(incomingLog)
    const changedRowsJson = changedRows.length ? JSON.stringify(changedRows) : ''

    await emitRecordLocksEvent('record_locks.incoming_changes.available', {
      resourceKind: input.resourceKind,
      resourceId: input.resourceId,
      tenantId: input.tenantId,
      organizationId,
      incomingActorUserId: input.userId,
      incomingActionLogId: incomingLog?.id ?? null,
      recipientUserIds: authorizedRecipients,
      changedFields: changedFields || '-',
      changedRowsJson,
    }, organizationEventScope({ tenantId: input.tenantId, organizationId: normalizeScopeOrganization(input.organizationId) }))
  }

  private async findIncomingChangesOrganization(
    scope: RecordLockAuditScope,
    actionLogId: string,
    organizationIds: ReadonlySet<string | null>,
  ): Promise<string | null | undefined> {
    const { tenantId, resourceKind, resourceId } = scope
    for (const organizationId of organizationIds) {
      if (await this.findActionLogById(actionLogId, { tenantId, resourceKind, resourceId, organizationId })) {
        return organizationId
      }
    }
    return undefined
  }

  async emitRecordDeletedNotificationAfterMutation(input: {
    tenantId: string
    organizationId?: string | null
    userId: string
    resourceKind: string
    resourceId: string
    method: 'PUT' | 'DELETE'
  }): Promise<void> {
    if (input.method !== 'DELETE') return
    const settings = await this.getSettings(input.tenantId)
    if (!isRecordLockingEnabledForResource(settings, input.resourceKind)) return

    const now = new Date()
    let activeLocks = await this.findActiveLocks(input, now)
    if (!activeLocks.length) {
      const fallbackWhere: FilterQuery<RecordLock> = {
        tenantId: input.tenantId,
        deletedAt: null,
        resourceKind: input.resourceKind,
        resourceId: input.resourceId,
        status: ACTIVE_LOCK_STATUS,
      }
      const fallbackLocks = await this.em.find(RecordLock, fallbackWhere, { orderBy: { updatedAt: 'desc' } })
      activeLocks = Array.isArray(fallbackLocks) ? fallbackLocks : []
    }

    const recipientUserIds = new Set<string>()
    for (const lock of activeLocks) {
      if (lock.lockedByUserId !== input.userId) {
        recipientUserIds.add(lock.lockedByUserId)
      }
    }

    if (!recipientUserIds.size) {
      const fallbackWindowMs = Math.max((settings.timeoutSeconds ?? 300) * 1000, 60_000)
      const fallbackSince = new Date(now.getTime() - fallbackWindowMs)
      const recentLocks = await this.em.find(RecordLock, {
        tenantId: input.tenantId,
        deletedAt: null,
        resourceKind: input.resourceKind,
        resourceId: input.resourceId,
        updatedAt: { $gte: fallbackSince },
      }, { orderBy: { updatedAt: 'desc' }, limit: 50 })

      for (const lock of (Array.isArray(recentLocks) ? recentLocks : [])) {
        if (lock.lockedByUserId !== input.userId) {
          recipientUserIds.add(lock.lockedByUserId)
        }
      }
    }
    if (!recipientUserIds.size) return

    await emitRecordLocksEvent('record_locks.record.deleted', {
      resourceKind: input.resourceKind,
      resourceId: input.resourceId,
      tenantId: input.tenantId,
      organizationId: normalizeScopeOrganization(input.organizationId),
      deletedByUserId: input.userId,
      recipientUserIds: Array.from(recipientUserIds),
    }, organizationEventScope({ tenantId: input.tenantId, organizationId: normalizeScopeOrganization(input.organizationId) }))
  }

  async resolveConflictById(input: {
    conflictId: string
    tenantId: string
    organizationId?: string | null
    userId: string
    resolution: 'accept_incoming' | 'accept_mine' | 'merged'
  }): Promise<boolean> {
    const settings = await this.getSettings(input.tenantId)
    const canOverrideIncoming = await this.canUserOverrideIncoming(input, settings)
    const conflict = await this.em.findOne(RecordLockConflict, {
      id: input.conflictId,
      tenantId: input.tenantId,
      organizationId: normalizeScopeOrganization(input.organizationId),
      deletedAt: null,
    })
    if (!conflict || conflict.status !== 'pending' || conflict.conflictActorUserId !== input.userId) {
      return false
    }
    if ((input.resolution === 'accept_mine' || input.resolution === 'merged') && !canOverrideIncoming) {
      return false
    }
    await this.resolveConflict(conflict, input.resolution, input.userId)
    return true
  }

  private async canUserOverrideIncoming(
    input: Pick<RecordLockScope, 'tenantId' | 'organizationId' | 'userId'>,
    settings: RecordLockSettings,
  ): Promise<boolean> {
    if (!settings.allowIncomingOverride) return false
    if (!this.rbacService) return false

    try {
      return await this.rbacService.userHasAllFeatures(
        input.userId,
        ['record_locks.override_incoming'],
        {
          tenantId: input.tenantId,
          organizationId: normalizeScopeOrganization(input.organizationId),
        },
      )
    } catch {
      return false
    }
  }

  private async canUserForceRelease(
    input: Pick<RecordLockScope, 'tenantId' | 'organizationId' | 'userId'>,
    settings: RecordLockSettings,
  ): Promise<boolean> {
    if (!settings.allowForceUnlock) return false
    if (!this.rbacService) return false

    try {
      return await this.rbacService.userHasAllFeatures(
        input.userId,
        ['record_locks.force_release'],
        {
          tenantId: input.tenantId,
          organizationId: normalizeScopeOrganization(input.organizationId),
        },
      )
    } catch {
      return false
    }
  }

  private pruneLockCleanupState(now: number): void {
    for (const [tenantId, state] of lockCleanupStateByTenant.entries()) {
      if (!state.inFlight && now - state.lastSeenAt > LOCK_CLEANUP_STATE_TTL_MS) {
        lockCleanupStateByTenant.delete(tenantId)
      }
    }

    if (lockCleanupStateByTenant.size <= LOCK_CLEANUP_STATE_MAX_ENTRIES) return

    const removable = Array.from(lockCleanupStateByTenant.entries())
      .filter(([, state]) => !state.inFlight)
      .sort((left, right) => left[1].lastSeenAt - right[1].lastSeenAt)
    const overflow = lockCleanupStateByTenant.size - LOCK_CLEANUP_STATE_MAX_ENTRIES
    for (const [tenantId] of removable.slice(0, Math.max(0, overflow))) {
      lockCleanupStateByTenant.delete(tenantId)
    }
  }

  private scheduleCleanup(tenantId: string): void {
    const now = Date.now()
    this.pruneLockCleanupState(now)
    const state = lockCleanupStateByTenant.get(tenantId) ?? { lastRunAt: 0, inFlight: false, lastSeenAt: now }
    state.lastSeenAt = now
    lockCleanupStateByTenant.set(tenantId, state)
    if (state.inFlight) return
    if (now - state.lastRunAt < LOCK_CLEANUP_INTERVAL_MS) return

    state.inFlight = true
    state.lastRunAt = now
    lockCleanupStateByTenant.set(tenantId, state)

    void this.cleanupHistoricalRecords(tenantId).finally(() => {
      const current = lockCleanupStateByTenant.get(tenantId)
      if (!current) return
      current.inFlight = false
      lockCleanupStateByTenant.set(tenantId, current)
    })
  }

  private async cleanupHistoricalRecords(tenantId: string): Promise<void> {
    try {
      const db = getKysely(this.em)
      const now = Date.now()
      const lockCutoff = new Date(now - LOCK_RETENTION_MS)
      const resolvedConflictCutoff = new Date(now - RESOLVED_CONFLICT_RETENTION_MS)
      const pendingConflictCutoff = new Date(now - PENDING_CONFLICT_RETENTION_MS)
      const deletedAt = new Date(now)

      await db
        .updateTable('record_locks' as any)
        .set({
          deleted_at: deletedAt,
          updated_at: deletedAt,
        } as any)
        .where('tenant_id' as any, '=', tenantId)
        .where('deleted_at' as any, 'is', null as any)
        .where('status' as any, '!=', ACTIVE_LOCK_STATUS)
        .where('updated_at' as any, '<', lockCutoff)
        .execute()

      await db
        .updateTable('record_lock_conflicts' as any)
        .set({
          deleted_at: deletedAt,
          updated_at: deletedAt,
        } as any)
        .where('tenant_id' as any, '=', tenantId)
        .where('deleted_at' as any, 'is', null as any)
        .where((eb: any) => eb.or([
          eb.and([
            eb('status' as any, '=', 'pending'),
            eb('created_at' as any, '<', pendingConflictCutoff),
          ]),
          eb.and([
            eb('status' as any, '!=', 'pending'),
            eb('updated_at' as any, '<', resolvedConflictCutoff),
          ]),
        ]))
        .execute()
    } catch {
      // Best-effort cleanup must never fail lock workflows.
    }
  }

  private normalizeMutationHeaders(headers: Partial<RecordLockMutationHeaders>): Partial<RecordLockMutationHeaders> {
    const parsed = recordLockMutationHeaderSchema.partial().safeParse(headers)
    if (!parsed.success) return {}
    return parsed.data
  }

  private buildScopeWhere(scope: Pick<RecordLockScope, 'tenantId' | 'organizationId'>): {
    tenantId: string
    deletedAt: null
    organizationId?: string | null
  } {
    const where: {
      tenantId: string
      deletedAt: null
      organizationId?: string | null
    } = {
      tenantId: scope.tenantId,
      deletedAt: null,
    }

    if (scope.organizationId !== undefined) {
      where.organizationId = normalizeScopeOrganization(scope.organizationId)
    }

    return where
  }

  private async findActiveLocks(
    input: Pick<RecordLockScope, 'tenantId' | 'organizationId'> & RecordLockResource,
    now: Date,
    em: EntityManager = this.em,
  ): Promise<RecordLock[]> {
    const legacyFinder = (this as unknown as {
      findActiveLock?: (args: Pick<RecordLockScope, 'tenantId' | 'organizationId'> & RecordLockResource, at: Date) => Promise<RecordLock | null>
    }).findActiveLock
    if (typeof legacyFinder === 'function') {
      const legacyResult = await legacyFinder(input, now)
      return legacyResult ? [legacyResult] : []
    }

    const where: FilterQuery<RecordLock> = {
      ...this.buildScopeWhere(input),
      resourceKind: input.resourceKind,
      resourceId: input.resourceId,
      status: ACTIVE_LOCK_STATUS,
    }

    const locks = await em.find(RecordLock, where, { orderBy: { updatedAt: 'desc' } })
    if (!Array.isArray(locks) || !locks.length) return []

    let dirty = false
    const active: RecordLock[] = []
    const expiredLocks: RecordLock[] = []

    for (const lock of locks) {
      if (lock.expiresAt <= now) {
        this.markLockReleased(lock, {
          status: 'expired',
          reason: 'expired',
          releasedByUserId: lock.lockedByUserId,
          now,
        })
        dirty = true
        expiredLocks.push(lock)
        continue
      }

      active.push(lock)
    }

    if (dirty) await em.flush()
    if (expiredLocks.length) {
      const recipientUserIds = active.map((lock) => lock.lockedByUserId)
      for (const expiredLock of expiredLocks) {
        await emitRecordLocksEvent('record_locks.participant.left', {
          lockId: expiredLock.id,
          resourceKind: expiredLock.resourceKind,
          resourceId: expiredLock.resourceId,
          tenantId: expiredLock.tenantId,
          organizationId: expiredLock.organizationId,
          leftUserId: expiredLock.lockedByUserId,
          reason: 'expired',
          recipientUserIds,
          activeParticipantCount: active.length,
        }, organizationEventScope(expiredLock))
      }
    }
    return active
  }

  private async countActiveLocksForUser(
    input: Pick<RecordLockScope, 'tenantId' | 'organizationId' | 'userId'>,
    now: Date,
    em: EntityManager = this.em,
  ): Promise<number> {
    const where: FilterQuery<RecordLock> = {
      ...this.buildScopeWhere(input),
      lockedByUserId: input.userId,
      status: ACTIVE_LOCK_STATUS,
      expiresAt: { $gt: now },
    }

    return em.count(RecordLock, where)
  }

  private async lockUserQuotaScope(
    em: EntityManager,
    input: Pick<RecordLockScope, 'tenantId' | 'organizationId' | 'userId'>,
  ): Promise<void> {
    const lockKey = [
      'record_locks',
      'quota',
      input.tenantId,
      normalizeScopeOrganization(input.organizationId) ?? 'global',
      input.userId,
    ].join(':')

    await em.execute('select pg_advisory_xact_lock(hashtext(?))', [lockKey])
  }

  private async findOwnedLockByToken(
    input: Pick<RecordLockScope, 'tenantId' | 'organizationId' | 'userId'> & RecordLockResource & { token?: string },
  ): Promise<RecordLock | null> {
    if (!input.token) return null

    const where: FilterQuery<RecordLock> = {
      ...this.buildScopeWhere(input),
      resourceKind: input.resourceKind,
      resourceId: input.resourceId,
      token: input.token,
      lockedByUserId: input.userId,
      status: ACTIVE_LOCK_STATUS,
    }

    return this.em.findOne(RecordLock, where)
  }

  private async findOwnedActiveLock(
    input: Pick<RecordLockScope, 'tenantId' | 'organizationId' | 'userId'> & RecordLockResource,
    em: EntityManager = this.em,
  ): Promise<RecordLock | null> {
    const where: FilterQuery<RecordLock> = {
      ...this.buildScopeWhere(input),
      resourceKind: input.resourceKind,
      resourceId: input.resourceId,
      lockedByUserId: input.userId,
      status: ACTIVE_LOCK_STATUS,
    }
    return em.findOne(RecordLock, where)
  }

  private async hasRecentSavedRelease(input: {
    tenantId: string
    organizationId?: string | null
    userId: string
    resourceKind: string
    resourceId: string
    now: Date
    exactOrganization?: boolean
  }): Promise<boolean> {
    const cutoff = new Date(input.now.getTime() - PARTICIPANT_REJOIN_AFTER_SAVE_SUPPRESS_MS)
    const where: FilterQuery<RecordLock> = {
      tenantId: input.tenantId,
      resourceKind: input.resourceKind,
      resourceId: input.resourceId,
      lockedByUserId: input.userId,
      status: 'released',
      releaseReason: 'saved',
      deletedAt: null,
      releasedAt: { $gte: cutoff },
    }
    if (input.organizationId !== undefined) {
      where.organizationId = normalizeScopeOrganization(input.organizationId)
    }

    const scoped = await this.em.findOne(RecordLock, where, { orderBy: { releasedAt: 'desc' } })
    if (scoped) return true
    if (input.exactOrganization || input.organizationId === undefined) return false

    return Boolean(await this.em.findOne(RecordLock, {
      tenantId: input.tenantId,
      resourceKind: input.resourceKind,
      resourceId: input.resourceId,
      lockedByUserId: input.userId,
      status: 'released',
      releaseReason: 'saved',
      deletedAt: null,
      releasedAt: { $gte: cutoff },
    }, { orderBy: { releasedAt: 'desc' } }))
  }

  private markLockReleased(
    lock: RecordLock,
    params: {
      status: RecordLockStatus
      reason: RecordLockReleaseReason
      releasedByUserId: string
      now: Date
    },
  ) {
    lock.status = params.status
    lock.releaseReason = params.reason
    lock.releasedByUserId = params.releasedByUserId
    lock.releasedAt = params.now
    lock.updatedAt = params.now
  }

  private exactAuditOrganization(
    input: RecordLockAuditScope,
  ): Extract<AuditHistoryOrganizationScope, { mode: 'exact' }> | null {
    const { organizationId, organizationScope, tenantId } = input
    if (organizationId === undefined || organizationScope === null) return null
    const exactOrganizationId = normalizeScopeOrganization(organizationId)
    if (organizationId !== null && !exactOrganizationId) return null
    if (organizationScope) {
      const { allowedIds, filterIds, selectedId } = organizationScope
      if (organizationScope.tenantId !== tenantId || organizationScope.selectionRejected) return null
      if (exactOrganizationId) {
        if ([allowedIds, filterIds].some((ids) => ids && !ids.includes(exactOrganizationId))) return null
      } else if (selectedId !== null || allowedIds?.length === 0 || filterIds?.length === 0) {
        return null
      }
    }
    return { mode: 'exact', organizationId: exactOrganizationId }
  }

  private async tenantLevelAuditOrganization(
    input: RecordLockScope & RecordLockAuditScope,
  ): Promise<Extract<AuditHistoryOrganizationScope, { mode: 'tenant-level-fallback' }> | null> {
    const { organizationScope, tenantId } = input
    if (
      input.organizationId !== null
      || !organizationScope
      || organizationScope.selectedId !== null
      || organizationScope.tenantId !== tenantId
      || organizationScope.selectionRejected
    ) return null

    const { allowedIds, filterIds } = organizationScope
    const organizationIds = filterIds?.filter((id) => allowedIds === null || allowedIds.includes(id)) ?? allowedIds
    if (organizationIds) {
      return organizationIds.length ? { mode: 'tenant-level-fallback', organizationIds } : null
    }

    const acl = await this.rbacService?.loadAcl(input.userId, { tenantId, organizationId: null })
    return acl && (acl.isSuperAdmin || (acl.organizations === null && acl.features.length > 0))
      ? { mode: 'tenant-level-fallback', organizationIds: 'all-authorized' }
      : null
  }

  private async readLatestAuditHistory(
    input: RecordLockScope & RecordLockAuditScope,
    actorUserId?: string,
  ): Promise<AuditHistoryEntry | null> {
    const organization = this.exactAuditOrganization(input)
    if (!organization) return null
    const provider = this.resolveAuditHistory()
    if (!provider) return null

    const { tenantId, resourceKind, resourceId } = input
    const find = (scope: AuditHistoryOrganizationScope) => {
      const query = { tenantId, resourceKind, resourceId, organization: scope }
      return actorUserId === undefined
        ? provider.findLatestResourceHistory(query)
        : provider.findLatestActorHistory(query, actorUserId)
    }

    const scoped = await find(organization)
    if (scoped) return scoped

    const fallback = await this.tenantLevelAuditOrganization(input)
    return fallback ? find(fallback) : null
  }

  private findLatestActionLog(input: RecordLockScope & RecordLockAuditScope): Promise<AuditHistoryEntry | null> {
    return this.readLatestAuditHistory(input)
  }

  private async findLatestActionLogForGuard(
    input: RecordLockScope & RecordLockAuditScope,
    required: boolean,
  ): Promise<AuditHistoryEntry | null> {
    try {
      return await this.findLatestActionLog(input)
    } catch {
      reportHistoryLookupFailure()
      if (!required) return null
      throw new RecordLockHistoryUnavailableError()
    }
  }

  private findLatestActionLogByActor(
    input: RecordLockScope & RecordLockAuditScope,
    actorUserId: string,
  ): Promise<AuditHistoryEntry | null> {
    return this.readLatestAuditHistory(input, actorUserId)
  }

  private summarizeChangedFieldsFromActionLog(log: AuditHistoryEntry | null): string {
    if (!log) return ''

    const changesJson = log?.changesJson
    if (changesJson) {
      const fromChanges = Object.keys(changesJson)
        .filter((field) => !shouldSkipConflictField(field))
        .slice(0, 12)
        .map(formatChangedFieldLabel)
        .join(', ')
      if (fromChanges) return fromChanges
    }

    const before = log.snapshotBefore
    const after = log.snapshotAfter
    if (!before || !after) return ''

    const diffPaths = new Set<string>()
    this.collectSnapshotDiffPaths(before, after, null, diffPaths, new Set<unknown>())

    return Array.from(diffPaths)
      .filter((field) => !shouldSkipConflictField(field))
      .sort((left, right) => left.localeCompare(right))
      .slice(0, 12)
      .map(formatChangedFieldLabel)
      .join(', ')
  }

  private buildIncomingChangeRowsFromActionLog(log: AuditHistoryEntry | null): Array<{
    field: string
    fieldKey: string
    incoming: string
    current: string
  }> {
    const changesJson = log?.changesJson
    if (!changesJson) return []

    const rows: Array<{ field: string; fieldKey: string; incoming: string; current: string }> = []
    for (const [rawField, rawChange] of Object.entries(changesJson)) {
      if (rows.length >= 12) break
      if (shouldSkipConflictField(rawField)) continue

      const change = isRecordValue(rawChange) ? rawChange : {}
      const incoming = Object.prototype.hasOwnProperty.call(change, 'to')
        ? formatNotificationValue(change.to)
        : '-'
      const current = Object.prototype.hasOwnProperty.call(change, 'from')
        ? formatNotificationValue(change.from)
        : '-'

      rows.push({
        field: formatChangedFieldLabel(rawField),
        fieldKey: rawField,
        incoming,
        current,
      })
    }

    return rows
  }

  private toParticipantView(lock: RecordLock): RecordLockParticipantView {
    return {
      userId: lock.lockedByUserId,
      lockedByIp: lock.lockedByIp ?? null,
      lockedAt: normalizeDate(lock.lockedAt),
      lastHeartbeatAt: normalizeDate(lock.lastHeartbeatAt),
      expiresAt: normalizeDate(lock.expiresAt),
    }
  }

  private sortLocksByJoinOrder(locks: RecordLock[]): RecordLock[] {
    return [...locks].sort((left, right) => {
      const leftLockedAt = left.lockedAt instanceof Date ? left.lockedAt.getTime() : 0
      const rightLockedAt = right.lockedAt instanceof Date ? right.lockedAt.getTime() : 0
      if (leftLockedAt !== rightLockedAt) return leftLockedAt - rightLockedAt

      const leftCreatedAt = left.createdAt instanceof Date ? left.createdAt.getTime() : 0
      const rightCreatedAt = right.createdAt instanceof Date ? right.createdAt.getTime() : 0
      if (leftCreatedAt !== rightCreatedAt) return leftCreatedAt - rightCreatedAt

      return left.id.localeCompare(right.id)
    })
  }

  private toLockView(lock: RecordLock, includeToken: boolean, activeLocks: RecordLock[] = [lock]): RecordLockView {
    const participants = activeLocks.map((item) => this.toParticipantView(item))
    return {
      id: lock.id,
      resourceKind: lock.resourceKind,
      resourceId: lock.resourceId,
      token: includeToken ? lock.token : null,
      strategy: lock.strategy,
      status: lock.status,
      lockedByUserId: lock.lockedByUserId,
      lockedByIp: lock.lockedByIp ?? null,
      baseActionLogId: lock.baseActionLogId,
      lockedAt: normalizeDate(lock.lockedAt),
      lastHeartbeatAt: normalizeDate(lock.lastHeartbeatAt),
      expiresAt: normalizeDate(lock.expiresAt),
      participants,
      activeParticipantCount: participants.length,
    }
  }

  private async createConflict(input: {
    scope: Pick<RecordLockScope, 'tenantId' | 'organizationId'> & RecordLockResource
    baseActionLogId: string | null
    incomingActionLogId: string | null
    conflictActorUserId: string
    incomingActorUserId: string | null
  }): Promise<RecordLockConflict> {
    const dedupeKey = [
      'record_locks',
      'conflict',
      input.scope.tenantId,
      normalizeScopeOrganization(input.scope.organizationId) ?? 'global',
      input.scope.resourceKind,
      input.scope.resourceId,
      input.conflictActorUserId,
      input.baseActionLogId ?? 'none',
      input.incomingActionLogId ?? 'none',
    ].join(':')

    const result = await this.em.transactional(async (tx) => {
      try {
        const db = getKysely(tx as EntityManager)
        await sql`select pg_advisory_xact_lock(hashtext(${dedupeKey}))`.execute(db)
      } catch {
        // Best-effort lock; fallback to find-first behavior below.
      }

      const existing = await this.findPendingConflictByFingerprint(tx as EntityManager, input)
      if (existing) {
        return { conflict: existing, created: false as const }
      }

      const conflict = tx.create(RecordLockConflict, {
        resourceKind: input.scope.resourceKind,
        resourceId: input.scope.resourceId,
        status: 'pending',
        resolution: null,
        baseActionLogId: input.baseActionLogId,
        incomingActionLogId: input.incomingActionLogId,
        conflictActorUserId: input.conflictActorUserId,
        incomingActorUserId: input.incomingActorUserId,
        tenantId: input.scope.tenantId,
        organizationId: normalizeScopeOrganization(input.scope.organizationId),
      })

      tx.persist(conflict)
      await tx.flush()
      return { conflict, created: true as const }
    })

    if (result.created) {
      await emitRecordLocksEvent('record_locks.conflict.detected', {
        conflictId: result.conflict.id,
        resourceKind: result.conflict.resourceKind,
        resourceId: result.conflict.resourceId,
        tenantId: result.conflict.tenantId,
        organizationId: result.conflict.organizationId,
        conflictActorUserId: result.conflict.conflictActorUserId,
        incomingActorUserId: result.conflict.incomingActorUserId,
        baseActionLogId: result.conflict.baseActionLogId,
        incomingActionLogId: result.conflict.incomingActionLogId,
      }, organizationEventScope(result.conflict))
    }

    return result.conflict
  }

  private findPendingConflictByFingerprint(
    em: EntityManager,
    input: {
      scope: Pick<RecordLockScope, 'tenantId' | 'organizationId'> & RecordLockResource
      baseActionLogId: string | null
      incomingActionLogId: string | null
      conflictActorUserId: string
    },
  ): Promise<RecordLockConflict | null> {
    return em.findOne(RecordLockConflict, {
      tenantId: input.scope.tenantId,
      organizationId: normalizeScopeOrganization(input.scope.organizationId),
      resourceKind: input.scope.resourceKind,
      resourceId: input.scope.resourceId,
      conflictActorUserId: input.conflictActorUserId,
      status: 'pending',
      baseActionLogId: input.baseActionLogId,
      incomingActionLogId: input.incomingActionLogId,
      deletedAt: null,
    }, { orderBy: { createdAt: 'desc' } })
  }

  private async resolveConflict(
    conflict: RecordLockConflict,
    resolution: 'accept_incoming' | Extract<RecordLockMutationHeaders['resolution'], 'accept_mine' | 'merged'>,
    resolvedByUserId: string,
  ): Promise<void> {
    const now = new Date()

    const resolutionMap: Record<'accept_incoming' | Extract<RecordLockMutationHeaders['resolution'], 'accept_mine' | 'merged'>, {
      status: RecordLockConflictStatus
      resolution: RecordLockConflictResolution
    }> = {
      accept_incoming: { status: 'resolved_accept_incoming', resolution: 'accept_incoming' },
      accept_mine: { status: 'resolved_accept_mine', resolution: 'accept_mine' },
      merged: { status: 'resolved_merged', resolution: 'merged' },
    }

    const target = resolutionMap[resolution]
    conflict.status = target.status
    conflict.resolution = target.resolution
    conflict.resolvedByUserId = resolvedByUserId
    conflict.resolvedAt = now
    conflict.updatedAt = now
    await this.em.flush()

    await emitRecordLocksEvent('record_locks.conflict.resolved', {
      conflictId: conflict.id,
      resourceKind: conflict.resourceKind,
      resourceId: conflict.resourceId,
      tenantId: conflict.tenantId,
      organizationId: conflict.organizationId,
      conflictActorUserId: conflict.conflictActorUserId,
      incomingActorUserId: conflict.incomingActorUserId,
      resolution: conflict.resolution,
      resolvedByUserId,
    }, organizationEventScope(conflict))
  }

  private async findConflictById(
    conflictId: string,
    scope: Pick<RecordLockScope, 'tenantId' | 'organizationId'> & RecordLockResource,
  ): Promise<RecordLockConflict | null> {
    const where: FilterQuery<RecordLockConflict> = {
      id: conflictId,
      tenantId: scope.tenantId,
      resourceKind: scope.resourceKind,
      resourceId: scope.resourceId,
      deletedAt: null,
    }

    if (scope.organizationId !== undefined) {
      where.organizationId = normalizeScopeOrganization(scope.organizationId)
    }

    const scoped = await this.em.findOne(RecordLockConflict, where)
    if (scoped || scope.organizationId === undefined) return scoped

    return this.em.findOne(RecordLockConflict, {
      id: conflictId,
      tenantId: scope.tenantId,
      resourceKind: scope.resourceKind,
      resourceId: scope.resourceId,
      deletedAt: null,
    })
  }

  private async findActionLogById(
    logId: string | null,
    scope: RecordLockAuditScope,
  ): Promise<AuditHistoryEntry | null> {
    if (!logId) return null
    const organization = this.exactAuditOrganization(scope)
    if (!organization) return null

    const { tenantId, resourceKind, resourceId } = scope
    try {
      return await this.resolveAuditHistory()?.findResourceHistoryById({
        tenantId, resourceKind, resourceId, organization,
      }, logId) ?? null
    } catch {
      reportHistoryLookupFailure()
      return null
    }
  }

  private collectSnapshotDiffPaths(
    before: unknown,
    after: unknown,
    pathPrefix: string | null,
    output: Set<string>,
    seen: Set<unknown>,
  ): void {
    if (valuesEqual(before, after)) return

    const beforeRecord = isRecordValue(before) && !(before instanceof Date) ? before : null
    const afterRecord = isRecordValue(after) && !(after instanceof Date) ? after : null
    if (
      (!beforeRecord && !afterRecord)
      || (!beforeRecord && before != null)
      || (!afterRecord && after != null)
      || (beforeRecord && seen.has(beforeRecord))
      || (afterRecord && seen.has(afterRecord))
    ) {
      if (pathPrefix) output.add(pathPrefix)
      return
    }

    if (beforeRecord) seen.add(beforeRecord)
    if (afterRecord) seen.add(afterRecord)

    const keys = new Set([...Object.keys(beforeRecord ?? {}), ...Object.keys(afterRecord ?? {})])
    for (const key of keys) {
      if (SKIPPED_CONFLICT_FIELDS.has(key)) continue
      const nextPath = pathPrefix ? `${pathPrefix}.${key}` : key
      const beforeValue = beforeRecord && Object.hasOwn(beforeRecord, key) ? beforeRecord[key] : undefined
      const afterValue = afterRecord && Object.hasOwn(afterRecord, key) ? afterRecord[key] : undefined
      this.collectSnapshotDiffPaths(beforeValue, afterValue, nextPath, output, seen)
    }

    if (beforeRecord) seen.delete(beforeRecord)
    if (afterRecord) seen.delete(afterRecord)
  }

  private async buildConflictChanges(
    conflict: RecordLockConflict,
    mutationPayload: Record<string, unknown> | null,
    requestScope: RecordLockAuditScope,
  ): Promise<RecordLockConflictChange[]> {
    const scope = {
      tenantId: conflict.tenantId,
      organizationId: requestScope.organizationId === conflict.organizationId ? conflict.organizationId : undefined,
      organizationScope: requestScope.organizationScope,
      resourceKind: conflict.resourceKind,
      resourceId: conflict.resourceId,
    }

    const baseLog = await this.findActionLogById(conflict.baseActionLogId, scope)
    const incomingLog = await this.findActionLogById(conflict.incomingActionLogId, scope)

    const baseSnapshot = baseLog?.snapshotAfter ?? null
    const incomingBeforeSnapshot = incomingLog?.snapshotBefore ?? null
    const incomingAfterSnapshot = incomingLog?.snapshotAfter ?? null
    const fallbackBaseSnapshot = baseSnapshot ?? incomingBeforeSnapshot

    const changeMap = new Map<string, { baseValue: unknown; incomingValue: unknown }>()

    const incomingChanges = incomingLog?.changesJson
    if (incomingChanges) {
      for (const [fieldPathRaw, rawChange] of Object.entries(incomingChanges)) {
        const fieldPath = fieldPathRaw.trim()
        if (shouldSkipConflictField(fieldPath)) continue

        const changeRecord = isRecordValue(rawChange) ? rawChange : null
        const recordedBaseValue = readPathValue(baseSnapshot, fieldPath)
        const fromValue = recordedBaseValue !== MISSING_CONFLICT_VALUE
          ? recordedBaseValue
          : changeRecord && Object.hasOwn(changeRecord, 'from')
            ? changeRecord.from
            : readPathValueLoose(fallbackBaseSnapshot, fieldPath)
        const toValue = changeRecord && Object.prototype.hasOwnProperty.call(changeRecord, 'to')
          ? changeRecord.to
          : readPathValueLoose(incomingAfterSnapshot, fieldPath)

        changeMap.set(fieldPath, {
          baseValue: fromValue === MISSING_CONFLICT_VALUE ? null : normalizeConflictValue(fromValue),
          incomingValue: toValue === MISSING_CONFLICT_VALUE ? null : normalizeConflictValue(toValue),
        })
      }
    }

    if (!changeMap.size && fallbackBaseSnapshot && incomingAfterSnapshot) {
      const diffPaths = new Set<string>()
      this.collectSnapshotDiffPaths(
        fallbackBaseSnapshot,
        incomingAfterSnapshot,
        null,
        diffPaths,
        new Set<unknown>(),
      )

      for (const fieldPath of diffPaths) {
        if (shouldSkipConflictField(fieldPath)) continue
        const fromValue = readPathValue(fallbackBaseSnapshot, fieldPath)
        const toValue = readPathValue(incomingAfterSnapshot, fieldPath)
        const baseValue = fromValue === MISSING_CONFLICT_VALUE ? null : normalizeConflictValue(fromValue)
        const incomingValue = toValue === MISSING_CONFLICT_VALUE ? null : normalizeConflictValue(toValue)
        if (valuesEqual(baseValue, incomingValue)) continue
        changeMap.set(fieldPath, { baseValue, incomingValue })
      }
    }

    const submittedValues = new Map<string, unknown>()
    if (mutationPayload) {
      const fieldPaths = new Set(changeMap.keys())
      this.collectSnapshotDiffPaths(null, incomingAfterSnapshot, null, fieldPaths, new Set<unknown>())
      for (const fieldPath of Object.keys(mutationPayload)) {
        if (!isRecordValue(mutationPayload[fieldPath])
          && readPathValue(incomingAfterSnapshot, fieldPath) !== MISSING_CONFLICT_VALUE) {
          fieldPaths.add(fieldPath)
        }
      }

      const matchedFields = new Map<string, string | null>()
      for (const fieldPath of fieldPaths) {
        const payloadPath = buildPathVariants(fieldPath).find((variant) =>
          readPathValue(mutationPayload, variant, changeMap.has(fieldPath)) !== MISSING_CONFLICT_VALUE,
        )
        if (!payloadPath) continue
        if (payloadPath === fieldPath || !matchedFields.has(payloadPath)) {
          matchedFields.set(payloadPath, fieldPath)
        } else if (matchedFields.get(payloadPath) !== payloadPath) {
          matchedFields.set(payloadPath, null)
        }
      }

      for (const [payloadPath, fieldPath] of matchedFields) {
        if (!fieldPath) continue
        submittedValues.set(fieldPath, readPathValue(mutationPayload, payloadPath, changeMap.has(fieldPath)))
      }
    }

    if (!changeMap.size && incomingAfterSnapshot) {
      for (const [fieldPath, mineValue] of submittedValues) {
        if (shouldSkipConflictField(fieldPath)) continue
        const incomingValue = readPathValue(incomingAfterSnapshot, fieldPath)
        if (incomingValue === MISSING_CONFLICT_VALUE || valuesEqual(mineValue, incomingValue)) continue
        const baseValue = readPathValue(fallbackBaseSnapshot, fieldPath)
        changeMap.set(fieldPath, {
          baseValue: baseValue === MISSING_CONFLICT_VALUE ? null : normalizeConflictValue(baseValue),
          incomingValue: normalizeConflictValue(incomingValue),
        })
      }
    }

    if (!changeMap.size) return []

    const allFields = Array.from(changeMap.keys())
    const preferredFields = allFields.filter((fieldPath) =>
      submittedValues.has(fieldPath)
      && !valuesEqual(submittedValues.get(fieldPath), changeMap.get(fieldPath)?.incomingValue),
    )
    const selectedFields = (preferredFields.length ? preferredFields : allFields)
      .filter((fieldPath) => !shouldSkipConflictField(fieldPath))
      .sort((left, right) => left.localeCompare(right))
      .slice(0, 25)

    return selectedFields.map((fieldPath) => {
      const entry = changeMap.get(fieldPath) ?? { baseValue: null, incomingValue: null }
      const mineValue = submittedValues.has(fieldPath) ? submittedValues.get(fieldPath) : entry.baseValue

      return {
        field: fieldPath,
        displayValue: normalizeConflictValue(entry.baseValue),
        baseValue: normalizeConflictValue(entry.baseValue),
        incomingValue: normalizeConflictValue(entry.incomingValue),
        mineValue: normalizeConflictValue(mineValue),
      }
    })
  }

  private async toConflictPayload(
    conflict: RecordLockConflict,
    mutationPayload: Record<string, unknown> | null,
    allowIncomingOverride: boolean,
    canOverrideIncoming: boolean,
    requestScope: RecordLockAuditScope,
  ): Promise<RecordLockConflictPayload> {
    const changes = await this.buildConflictChanges(conflict, mutationPayload, requestScope)
    return {
      id: conflict.id,
      resourceKind: conflict.resourceKind,
      resourceId: conflict.resourceId,
      baseActionLogId: conflict.baseActionLogId,
      incomingActionLogId: conflict.incomingActionLogId,
      allowIncomingOverride,
      canOverrideIncoming,
      resolutionOptions: canOverrideIncoming ? ['accept_mine'] : [],
      changes,
    }
  }
}

export function createRecordLockService(deps: RecordLockServiceDeps): RecordLockService {
  return new RecordLockService(deps)
}
