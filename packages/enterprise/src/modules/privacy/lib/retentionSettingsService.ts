import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import type {
  ModuleConfigKeyRef,
  ModuleConfigRecord,
  ModuleConfigService,
  ModuleConfigTenantMutation,
} from '@open-mercato/core/modules/configs/lib/module-config-service'
import {
  enforceCommandOptimisticLockWithGuards,
  enforceRecordGoneIsConflict,
  optimisticLockConflictFromUniqueViolation,
} from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { isNotYetSavedVersion } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getModules } from '@open-mercato/shared/lib/modules/registry'
import type { Module } from '@open-mercato/shared/modules/registry'
import { getPrivacyDeclarations } from '@open-mercato/shared/modules/privacy'
import { hasEnabledModulesRegistry, isModuleEnabled } from '@open-mercato/shared/security/enabledModulesRegistry'
import type { DataExitSubjectActor } from '../../../lib/data-exit-subject-contract'
import { emitPrivacyEvent } from '../events'
import { actorHasFeature, isValidUuid } from './access'
import {
  PRIVACY_ACTION_LOG_MIN_RETENTION_DAYS,
  PRIVACY_ACTION_LOG_RECOMMENDED_RETENTION_DAYS,
  PRIVACY_AI_CONVERSATIONS_RECOMMENDED_RETENTION_DAYS,
  PRIVACY_MAX_RETENTION_DAYS,
  PRIVACY_RETENTION_MANAGE_FEATURE,
  PRIVACY_RETENTION_SETTINGS_RESOURCE_KIND,
} from './constants'
import { PrivacyRequestError } from './errors'

const logger = createLogger('enterprise:privacy').child({ component: 'retention-settings-service' })

const ACTION_LOG_CLASS_IDS = new Set(['audit_logs.action_logs', 'audit_logs.action_log'])
const ACTION_LOG_SETTING_KEYS = new Set([
  'audit_logs.retention.actionLogDays',
  'audit_logs.action_log_retention_days',
])

/**
 * Metadata for one privacy data class that declares a `retentionSetting` key
 * in its module's `privacy.ts` declaration.
 *
 * Shared contract for Phase 1 (settings API & UI) and Phase 2 (retention runner,
 * preview/apply, CLI, and scheduler).
 */
export type RegisteredRetentionClass = {
  /** Privacy data class identifier, e.g. `audit_logs.action_logs`. */
  classId: string
  /** Owning module identifier, e.g. `audit_logs`. */
  moduleId: string
  /** DI key of the owning module's `PrivacyHandler` implementing `pruneExpired`. */
  handler: string
  /** Canonical setting key declared on `PrivacyDataClass.retentionSetting`. */
  settingKey: string
  /**
   * Key name stored in `module_configs` under `(module_id = moduleId, name = configName, tenant_id = tenantId)`.
   * Strips a leading `${moduleId}.` prefix when present to match module readers
   * (`sales`, `checkout`, etc.).
   */
  configName: string
  /** Tables covered by this privacy data class. */
  tables: string[]
  /** Minimum allowed retention period in days when configured (90 for action logs, 1 otherwise). */
  minDays: number
  /** Documentation-recommended starting period in days, or `null` when controller-defined. */
  recommendedDays: number | null
}

/**
 * Per-class retention setting returned by `GET` and `PUT /api/privacy/settings`.
 */
export type PrivacyRetentionSettingItem = {
  classId: string
  settingKey: string
  days: number | null
  moduleId: string
  minDays: number
  recommendedDays: number | null
}

/**
 * Tenant-scoped retention settings snapshot returned by `PrivacyRetentionSettingsService`.
 * `updatedAt` is `null` before the tenant has saved any retention setting row.
 */
export type PrivacyRetentionSettingsSnapshot = {
  classes: PrivacyRetentionSettingItem[]
  updatedAt: string | null
}

export type GetPrivacyRetentionSettingsInput = {
  actor: DataExitSubjectActor
  tenantId: string
}

export type UpdatePrivacyRetentionSettingsInput = {
  actor: DataExitSubjectActor
  tenantId: string
  days: Record<string, number | null>
  expectedUpdatedAt?: string | null
  request?: Request | Headers | null
}

/**
 * DI service (`privacyRetentionSettingsService`) managing per-tenant GDPR retention
 * configuration over `module_configs`.
 *
 * Phase 2 retention preview/apply, scheduled runner, and CLI should depend on this
 * service (`listRegisteredClasses`, `getEffectiveTenantSettings`, `assertRetentionTenantAccess`)
 * instead of reading `module_configs` directly.
 */
export type PrivacyRetentionSettingsService = {
  listRegisteredClasses(): RegisteredRetentionClass[]
  assertRetentionTenantAccess(actor: DataExitSubjectActor, tenantId: string): void
  getSettings(input: GetPrivacyRetentionSettingsInput): Promise<PrivacyRetentionSettingsSnapshot>
  /**
   * Unauthenticated internal read for the system-scoped retention runner iterating
   * active tenants. Always reads tenant-scoped `module_configs` only (never instance fallbacks).
   */
  getEffectiveTenantSettings(tenantId: string): Promise<PrivacyRetentionSettingsSnapshot>
  updateSettings(input: UpdatePrivacyRetentionSettingsInput): Promise<PrivacyRetentionSettingsSnapshot>
}

export type RetentionModuleSource = {
  id: string
  privacy?: Module['privacy']
}

export type CreatePrivacyRetentionSettingsServiceDeps = {
  container: AwilixContainer
  /** Unused; retained as optional for backward compatibility with existing callers. */
  em?: EntityManager
  getModules?: () => ReadonlyArray<RetentionModuleSource>
}

export function isActionLogRetentionClass(classId: string, settingKey: string): boolean {
  return ACTION_LOG_CLASS_IDS.has(classId) || ACTION_LOG_SETTING_KEYS.has(settingKey)
}

export function resolveMinRetentionDays(classId: string, settingKey: string): number {
  return isActionLogRetentionClass(classId, settingKey) ? PRIVACY_ACTION_LOG_MIN_RETENTION_DAYS : 1
}

export function resolveRecommendedRetentionDays(classId: string, settingKey: string): number | null {
  if (isActionLogRetentionClass(classId, settingKey)) {
    return PRIVACY_ACTION_LOG_RECOMMENDED_RETENTION_DAYS
  }
  if (classId === 'ai_assistant.conversations' || settingKey === 'ai_assistant.retention.conversationDays') {
    return PRIVACY_AI_CONVERSATIONS_RECOMMENDED_RETENTION_DAYS
  }
  return null
}

/**
 * Map `(moduleId, settingKey)` to the `module_configs.name` convention used by
 * module privacy handlers (e.g. `sales` + `sales.retention.commercialRecordsDays`
 * -> `retention.commercialRecordsDays`).
 */
export function resolveRetentionConfigName(moduleId: string, settingKey: string): string {
  const trimmedKey = settingKey.trim()
  const prefix = `${moduleId}.`
  if (trimmedKey.startsWith(prefix) && trimmedKey.length > prefix.length) {
    return trimmedKey.slice(prefix.length)
  }
  return trimmedKey
}

export function listRegisteredRetentionClasses(
  modules?: ReadonlyArray<RetentionModuleSource>,
): RegisteredRetentionClass[] {
  const activeModules = modules ?? getModules()
  const declarations = getPrivacyDeclarations(activeModules)
  const seenKeys = new Set<string>()
  const result: RegisteredRetentionClass[] = []

  for (const decl of declarations) {
    for (const dataClass of decl.dataClasses) {
      const settingKey = typeof dataClass.retentionSetting === 'string' ? dataClass.retentionSetting.trim() : ''
      if (!settingKey) continue
      if (seenKeys.has(settingKey)) continue
      seenKeys.add(settingKey)
      result.push({
        classId: dataClass.id,
        moduleId: decl.moduleId,
        handler: dataClass.handler,
        settingKey,
        configName: resolveRetentionConfigName(decl.moduleId, settingKey),
        tables: [...dataClass.tables],
        minDays: resolveMinRetentionDays(dataClass.id, settingKey),
        recommendedDays: resolveRecommendedRetentionDays(dataClass.id, settingKey),
      })
    }
  }

  return result.sort((left, right) => left.classId.localeCompare(right.classId, 'en'))
}

export function assertRetentionTenantAccess(actor: DataExitSubjectActor, tenantId: string): void {
  if (!actorHasFeature(actor, PRIVACY_RETENTION_MANAGE_FEATURE)) {
    throw new PrivacyRequestError('forbidden', undefined, 403, {
      missingFeature: PRIVACY_RETENTION_MANAGE_FEATURE,
    })
  }
  if (actor.isApiKey && Boolean(actor.organizationId)) {
    throw new PrivacyRequestError('scope_forbidden')
  }
  if (!isValidUuid(tenantId)) {
    throw new PrivacyRequestError('validation_failed', undefined, 422, {
      fieldErrors: { tenantId: ['Invalid tenant identifier.'] },
    })
  }
  if (actor.isSuperAdmin && !actor.isApiKey) return
  if (!actor.tenantId || actor.tenantId !== tenantId) {
    throw new PrivacyRequestError('scope_forbidden')
  }
  if (actor.allowedOrganizationIds !== null) {
    throw new PrivacyRequestError('scope_forbidden')
  }
}

function parsePositiveRetentionDays(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && Number.isInteger(raw) && raw > 0) {
    return raw
  }
  if (typeof raw === 'string' && raw.trim().length > 0) {
    const parsed = Number(raw.trim())
    if (Number.isFinite(parsed) && Number.isInteger(parsed) && parsed > 0) {
      return parsed
    }
  }
  return null
}

function rowKey(moduleId: string, name: string): string {
  return `${moduleId}\0${name}`
}

function buildRetentionReadKeys(classes: readonly RegisteredRetentionClass[]): ModuleConfigKeyRef[] {
  const keys: ModuleConfigKeyRef[] = []
  const seen = new Set<string>()
  for (const cls of classes) {
    const primaryKey = rowKey(cls.moduleId, cls.configName)
    if (!seen.has(primaryKey)) {
      seen.add(primaryKey)
      keys.push({ moduleId: cls.moduleId, name: cls.configName })
    }
    if (cls.settingKey !== cls.configName) {
      const legacyKey = rowKey(cls.moduleId, cls.settingKey)
      if (!seen.has(legacyKey)) {
        seen.add(legacyKey)
        keys.push({ moduleId: cls.moduleId, name: cls.settingKey })
      }
    }
  }
  return keys
}

function resolveModuleConfigService(container: AwilixContainer): ModuleConfigService | null {
  if (hasEnabledModulesRegistry() && !isModuleEnabled('configs')) {
    return null
  }
  return tryResolve<ModuleConfigService>(container, 'moduleConfigService') ?? null
}

async function loadTenantRetentionRecords(
  container: AwilixContainer,
  tenantId: string,
  classes: readonly RegisteredRetentionClass[],
): Promise<ModuleConfigRecord[]> {
  if (classes.length === 0) return []
  const configService = resolveModuleConfigService(container)
  if (!configService) return []

  const readKeys = buildRetentionReadKeys(classes)
  if (typeof configService.getTenantRecords === 'function') {
    return configService.getTenantRecords(tenantId, readKeys)
  }

  if (typeof configService.getRecord === 'function') {
    const records = await Promise.all(
      readKeys.map((key) => configService.getRecord(key.moduleId, key.name, { tenantId })),
    )
    return records.filter(
      (record): record is ModuleConfigRecord =>
        record !== null && record.source === 'tenant' && record.tenantId === tenantId,
    )
  }

  return []
}

function buildSnapshotFromRecords(
  classes: readonly RegisteredRetentionClass[],
  records: readonly ModuleConfigRecord[],
): PrivacyRetentionSettingsSnapshot {
  const byKey = new Map<string, ModuleConfigRecord>()
  let maxUpdatedAtMs = 0
  let hasRow = false

  for (const record of records) {
    byKey.set(rowKey(record.moduleId, record.name), record)
    const updatedAtMs = Date.parse(record.updatedAt)
    if (Number.isFinite(updatedAtMs)) {
      hasRow = true
      if (updatedAtMs > maxUpdatedAtMs) {
        maxUpdatedAtMs = updatedAtMs
      }
    }
  }

  const items: PrivacyRetentionSettingItem[] = classes.map((cls) => {
    const primary = byKey.get(rowKey(cls.moduleId, cls.configName))
    const legacy = cls.settingKey !== cls.configName
      ? byKey.get(rowKey(cls.moduleId, cls.settingKey))
      : undefined
    const rawValue = primary !== undefined ? primary.value : legacy?.value
    return {
      classId: cls.classId,
      settingKey: cls.settingKey,
      days: parsePositiveRetentionDays(rawValue),
      moduleId: cls.moduleId,
      minDays: cls.minDays,
      recommendedDays: cls.recommendedDays,
    }
  })

  return {
    classes: items,
    updatedAt: hasRow && maxUpdatedAtMs > 0 ? new Date(maxUpdatedAtMs).toISOString() : null,
  }
}

async function translateValidationFallback(key: string, fallback: string): Promise<string> {
  try {
    const { translate } = await resolveTranslations()
    return translate(key, fallback)
  } catch {
    return fallback
  }
}

export function createPrivacyRetentionSettingsService(
  deps: CreatePrivacyRetentionSettingsServiceDeps,
): PrivacyRetentionSettingsService {
  const { container } = deps
  const readModules = deps.getModules ?? getModules

  const listRegisteredClasses = (): RegisteredRetentionClass[] => listRegisteredRetentionClasses(readModules())

  const getEffectiveTenantSettings = async (tenantId: string): Promise<PrivacyRetentionSettingsSnapshot> => {
    if (!isValidUuid(tenantId)) {
      throw new PrivacyRequestError('validation_failed', undefined, 422, {
        fieldErrors: { tenantId: ['Invalid tenant identifier.'] },
      })
    }
    const classes = listRegisteredClasses()
    const records = await loadTenantRetentionRecords(container, tenantId, classes)
    return buildSnapshotFromRecords(classes, records)
  }

  const getSettings = async (
    input: GetPrivacyRetentionSettingsInput,
  ): Promise<PrivacyRetentionSettingsSnapshot> => {
    assertRetentionTenantAccess(input.actor, input.tenantId)
    return getEffectiveTenantSettings(input.tenantId)
  }

  const updateSettings = async (
    input: UpdatePrivacyRetentionSettingsInput,
  ): Promise<PrivacyRetentionSettingsSnapshot> => {
    assertRetentionTenantAccess(input.actor, input.tenantId)

    const classes = listRegisteredClasses()
    const classesBySettingKey = new Map(classes.map((cls) => [cls.settingKey, cls]))
    const fieldErrors: Record<string, string[]> = {}
    const normalizedDays = new Map<string, number | null>()

    for (const [settingKey, rawValue] of Object.entries(input.days)) {
      const cls = classesBySettingKey.get(settingKey)
      if (!cls) {
        fieldErrors[settingKey] = [
          await translateValidationFallback(
            'privacy.retention.errors.unknownSettingKey',
            'Unknown retention setting key.',
          ),
        ]
        continue
      }
      if (rawValue === null) {
        normalizedDays.set(settingKey, null)
        continue
      }
      if (typeof rawValue !== 'number' || !Number.isFinite(rawValue) || !Number.isInteger(rawValue)) {
        fieldErrors[settingKey] = [
          await translateValidationFallback(
            'privacy.retention.errors.wholeNumber',
            'Enter a whole number of days or leave unset.',
          ),
        ]
        continue
      }
      if (rawValue < cls.minDays) {
        fieldErrors[settingKey] = [
          cls.minDays === PRIVACY_ACTION_LOG_MIN_RETENTION_DAYS
            ? await translateValidationFallback(
                'privacy.retention.errors.actionLogMinDays',
                'Action log retention must be at least 90 days or left unset.',
              )
            : await translateValidationFallback(
                'privacy.retention.errors.minDays',
                'Retention period must be at least 1 day or left unset.',
              ),
        ]
        continue
      }
      if (rawValue > PRIVACY_MAX_RETENTION_DAYS) {
        fieldErrors[settingKey] = [
          await translateValidationFallback(
            'privacy.retention.errors.maxDays',
            'Retention period cannot exceed 36,500 days.',
          ),
        ]
        continue
      }
      normalizedDays.set(settingKey, rawValue)
    }

    if (Object.keys(fieldErrors).length > 0) {
      throw new PrivacyRequestError('validation_failed', undefined, 422, { fieldErrors })
    }

    const configService = resolveModuleConfigService(container)
    if (!configService || typeof configService.updateTenantRecordsAtomic !== 'function') {
      throw new PrivacyRequestError('configs_unavailable')
    }

    const expected = input.expectedUpdatedAt ?? null
    const readKeys = buildRetentionReadKeys(classes)
    const mutations: ModuleConfigTenantMutation[] = []

    for (const [settingKey, daysValue] of normalizedDays.entries()) {
      const cls = classesBySettingKey.get(settingKey)!
      mutations.push({
        moduleId: cls.moduleId,
        name: cls.configName,
        value: daysValue,
        mode: 'upsert',
      })
      // Clear any existing legacy full-key row so module fallback readers never revive stale values.
      if (cls.settingKey !== cls.configName) {
        mutations.push({
          moduleId: cls.moduleId,
          name: cls.settingKey,
          value: null,
          mode: 'updateIfExists',
        })
      }
    }

    const result = await configService.updateTenantRecordsAtomic({
      tenantId: input.tenantId,
      keys: readKeys,
      mutations,
      lockKey: `privacy_retention_settings:${input.tenantId.toLowerCase()}`,
      beforeWrite: async ({ maxUpdatedAt }) => {
        if (maxUpdatedAt !== null) {
          await enforceCommandOptimisticLockWithGuards(container, {
            resourceKind: PRIVACY_RETENTION_SETTINGS_RESOURCE_KIND,
            resourceId: input.tenantId,
            current: maxUpdatedAt,
            expected,
            request: input.request ?? null,
          })
        } else {
          enforceRecordGoneIsConflict({
            resourceKind: PRIVACY_RETENTION_SETTINGS_RESOURCE_KIND,
            resourceId: input.tenantId,
            expected,
            request: input.request ?? null,
          })
        }
      },
      onUniqueViolation: ({ error, constraintName, winnerUpdatedAt }) => {
        if (!isNotYetSavedVersion(expected)) return null
        return optimisticLockConflictFromUniqueViolation(error, {
          expected,
          current: winnerUpdatedAt,
          constraintName,
          resourceKind: PRIVACY_RETENTION_SETTINGS_RESOURCE_KIND,
        })
      },
    })

    const updatedSnapshot = buildSnapshotFromRecords(classes, result.records)

    if (result.touchedKeys.length > 0) {
      try {
        await emitPrivacyEvent(
          'privacy.retention_settings.updated',
          {
            tenantId: input.tenantId,
            organizationId: null,
            updatedKeys: Array.from(normalizedDays.keys()).sort((left, right) => left < right ? -1 : left > right ? 1 : 0),
            updatedAt: updatedSnapshot.updatedAt,
          },
          { persistent: false },
        )
      } catch (error) {
        logger.warn('Failed to emit privacy.retention_settings.updated event', { err: error })
      }
    }

    return updatedSnapshot
  }

  return {
    listRegisteredClasses,
    assertRetentionTenantAccess,
    getSettings,
    getEffectiveTenantSettings,
    updateSettings,
  }
}
