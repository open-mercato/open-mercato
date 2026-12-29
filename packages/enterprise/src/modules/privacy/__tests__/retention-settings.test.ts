import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import auditLogsPrivacy from '@open-mercato/core/modules/audit_logs/privacy'
import { createCacheService, runWithCacheTenant } from '@open-mercato/cache'
import {
  createModuleConfigService,
  type ModuleConfigRecord,
  type ModuleConfigService,
} from '@open-mercato/core/modules/configs/lib/module-config-service'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import {
  OPTIMISTIC_LOCK_CONFLICT_CODE,
  OPTIMISTIC_LOCK_HEADER_NAME,
  OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION,
} from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { registerModules, tryGetModules } from '@open-mercato/shared/lib/modules/registry'
import type { Module } from '@open-mercato/shared/modules/registry'
import type { DataExitSubjectActor } from '../../../lib/data-exit-subject-contract'
import { GET as settingsGet, PUT as settingsPut, metadata as settingsMetadata, openApi as settingsOpenApi } from '../api/settings/route'
import { privacyRetentionSettingsResponseSchema } from '../lib/apiSchemas'
import * as accessMod from '../lib/access'
import {
  PRIVACY_RETENTION_MANAGE_FEATURE,
  PRIVACY_RETENTION_QUEUE,
  PRIVACY_RETENTION_SETTINGS_RESOURCE_KIND,
  PRIVACY_RETENTION_SETTINGS_SERVICE_DI_KEY,
} from '../lib/constants'
import { isPrivacyRequestError } from '../lib/errors'
import {
  assertRetentionTenantAccess,
  createPrivacyRetentionSettingsService,
  listRegisteredRetentionClasses,
  resolveRetentionConfigName,
} from '../lib/retentionSettingsService'
import { metadata as retentionSweepWorkerMeta } from '../workers/retention-sweep'
import enLocale from '../i18n/en.json'
import deLocale from '../i18n/de.json'
import esLocale from '../i18n/es.json'
import koLocale from '../i18n/ko.json'
import plLocale from '../i18n/pl.json'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: jest.requireActual('@open-mercato/shared/lib/i18n/translate').createFallbackTranslator({}),
  })),
}))

jest.mock('../events', () => ({
  emitPrivacyEvent: jest.fn(async () => {}),
}))

const TENANT_A = '00000000-0000-4000-8000-000000000001'
const TENANT_B = '00000000-0000-4000-8000-000000000002'
const ORG_A = '00000000-0000-4000-8000-000000000011'
const ORG_B = '00000000-0000-4000-8000-000000000012'
const USER_ID = '00000000-0000-4000-8000-000000000099'

const sampleModules: ReadonlyArray<Pick<Module, 'id' | 'privacy'>> = [
  {
    id: 'audit_logs',
    privacy: {
      dataClasses: [
        {
          id: 'audit_logs.action_logs',
          subjectKinds: [],
          tables: ['action_logs'],
          handler: 'auditLogsPrivacyHandler',
          eraseMode: 'anonymize',
          capabilities: ['retention'],
          retentionSetting: 'audit_logs.retention.actionLogDays',
          retentionMinDays: 90,
          retentionRecommendedDays: 365,
          retentionInstallationDefault: {
            envVar: 'OM_AUDIT_LOGS_ACTION_LOGS_RETENTION_DAYS',
            defaultDays: 365,
          },
          labelKey: 'audit_logs.privacy.classes.action_logs',
        },
      ],
    },
  },
  {
    id: 'sales',
    privacy: {
      dataClasses: [
        {
          id: 'sales.documents',
          subjectKinds: ['customers:person'],
          tables: ['sales_orders'],
          handler: 'salesPrivacyHandler',
          eraseMode: 'anonymize',
          capabilities: ['retention'],
          retentionSetting: 'sales.retention.commercialRecordsDays',
        },
      ],
    },
  },
  {
    id: 'customers',
    privacy: {
      dataClasses: [
        {
          id: 'customers.person',
          subjectKinds: ['customers:person'],
          tables: ['customer_entities'],
          handler: 'customersPrivacyHandler',
          eraseMode: 'anonymize',
        },
      ],
    },
  },
]

function makeActor(overrides: Partial<DataExitSubjectActor> = {}): DataExitSubjectActor {
  return {
    userId: USER_ID,
    tenantId: TENANT_A,
    organizationId: ORG_A,
    isSuperAdmin: false,
    features: [PRIVACY_RETENTION_MANAGE_FEATURE],
    allowedOrganizationIds: null,
    isApiKey: false,
    ...overrides,
  }
}

type InMemoryConfigRow = {
  id: string
  moduleId: string
  name: string
  valueJson: unknown
  tenantId: string | null
  organizationId: string | null
  createdAt: Date
  updatedAt: Date
}

function createInMemoryConfigStore(initialRows: Array<Partial<InMemoryConfigRow>> = []) {
  const rows: InMemoryConfigRow[] = initialRows.map((entry, idx) => ({
    id: entry.id ?? `00000000-0000-4000-8000-00000000010${idx}`,
    moduleId: entry.moduleId ?? '',
    name: entry.name ?? '',
    valueJson: entry.valueJson ?? null,
    tenantId: entry.tenantId ?? null,
    organizationId: entry.organizationId ?? null,
    createdAt: entry.createdAt ?? new Date('2026-12-01T00:00:00.000Z'),
    updatedAt: entry.updatedAt ?? new Date('2026-12-01T00:00:00.000Z'),
  }))

  const execute = jest.fn(async () => [])
  let flushBehavior: (() => Promise<void>) | null = null

  const matchesWhere = (
    row: InMemoryConfigRow,
    where: { tenantId?: string | null; moduleId?: string | { $in?: string[] }; name?: string | { $in?: string[] } },
  ) => {
    const tenantMatches =
      where.tenantId === undefined
        ? true
        : where.tenantId === null
          ? row.tenantId === null
          : row.tenantId === where.tenantId
    const moduleMatches =
      where.moduleId === undefined
        ? true
        : typeof where.moduleId === 'string'
          ? row.moduleId === where.moduleId
          : !where.moduleId.$in || where.moduleId.$in.includes(row.moduleId)
    const nameMatches =
      where.name === undefined
        ? true
        : typeof where.name === 'string'
          ? row.name === where.name
          : !where.name.$in || where.name.$in.includes(row.name)
    return tenantMatches && moduleMatches && nameMatches
  }

  const repo = {
    findOne: jest.fn(async (where: { tenantId?: string | null; moduleId?: string; name?: string }) =>
      rows.find((row) => matchesWhere(row, where)) ?? null,
    ),
    find: jest.fn(async (where: { tenantId?: string | null; moduleId?: { $in?: string[] }; name?: { $in?: string[] } }) =>
      rows.filter((row) => matchesWhere(row, where)),
    ),
    create: jest.fn((data: Partial<InMemoryConfigRow>) => ({
      id: `00000000-0000-4000-8000-${String(rows.length + 1).padStart(12, '0')}`,
      moduleId: data.moduleId ?? '',
      name: data.name ?? '',
      valueJson: data.valueJson ?? null,
      tenantId: data.tenantId ?? null,
      organizationId: data.organizationId ?? null,
      createdAt: data.createdAt ?? new Date(),
      updatedAt: data.updatedAt ?? new Date(),
    })),
  }

  const pending: InMemoryConfigRow[] = []

  const em = {
    fork: jest.fn(() => em),
    transactional: jest.fn(async <T>(run: (txEm: EntityManager) => Promise<T>): Promise<T> => {
      pending.length = 0
      return run(em as unknown as EntityManager)
    }),
    execute,
    getRepository: jest.fn(() => repo),
    persist: jest.fn((entity: InMemoryConfigRow) => {
      if (!pending.includes(entity)) pending.push(entity)
    }),
    flush: jest.fn(async () => {
      if (flushBehavior) {
        const fn = flushBehavior
        flushBehavior = null
        await fn()
      }
      for (const entity of pending) {
        if (!rows.includes(entity)) rows.push(entity)
      }
      pending.length = 0
    }),
  } as unknown as EntityManager

  const cache = createCacheService({ strategy: 'memory' })
  const configContainer = {
    resolve: (token: string) => {
      if (token === 'em') return em
      if (token === 'cache') return cache
      throw new Error(`Unexpected token ${token}`)
    },
  } as unknown as AppContainer
  const moduleConfigService = createModuleConfigService(configContainer)

  const container = {
    hasRegistration: (k: string) => k === 'moduleConfigService',
    resolve: (k: string) => (k === 'moduleConfigService' ? moduleConfigService : undefined),
  } as unknown as AwilixContainer

  return {
    em,
    rows,
    execute,
    cache,
    moduleConfigService,
    container,
    setNextFlush(fn: () => Promise<void>) {
      flushBehavior = fn
    },
  }
}

describe('privacy retention settings service & helpers', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('preserves existing privacy:retention-sweep worker id on hyphenated queue metadata', () => {
    expect(retentionSweepWorkerMeta).toEqual({
      queue: PRIVACY_RETENTION_QUEUE,
      id: 'privacy:retention-sweep',
      concurrency: 1,
    })
    expect(PRIVACY_RETENTION_QUEUE).toBe('privacy-retention-sweep')
    expect(PRIVACY_RETENTION_QUEUE).not.toContain(':')
  })

  it('keeps all 5 locale files in sync for privacy.retention.* keys', () => {
    const enKeys = Object.keys(enLocale).sort()
    expect(Object.keys(deLocale).sort()).toEqual(enKeys)
    expect(Object.keys(esLocale).sort()).toEqual(enKeys)
    expect(Object.keys(koLocale).sort()).toEqual(enKeys)
    expect(Object.keys(plLocale).sort()).toEqual(enKeys)
  })

  it('keeps controller-managed command recovery outside configurable retention registration', () => {
    const classes = listRegisteredRetentionClasses([{ id: 'audit_logs', privacy: auditLogsPrivacy }])
    expect(classes.map((entry) => entry.classId)).toEqual(['audit_logs.action_logs'])
    expect(classes[0]).toMatchObject({ settingKey: 'audit_logs.retention.actionLogDays', minDays: 90, recommendedDays: 365 })
    expect(classes.some((entry) => entry.classId === 'audit_logs.command_recovery')).toBe(false)
  })

  it('discovers only data classes with retentionSetting and normalizes configName + minDays', () => {
    const classes = listRegisteredRetentionClasses(sampleModules)
    expect(classes.map((c) => ({
      classId: c.classId,
      moduleId: c.moduleId,
      settingKey: c.settingKey,
      configName: c.configName,
      minDays: c.minDays,
      recommendedDays: c.recommendedDays,
    }))).toEqual([
      {
        classId: 'audit_logs.action_logs',
        moduleId: 'audit_logs',
        settingKey: 'audit_logs.retention.actionLogDays',
        configName: 'retention.actionLogDays',
        minDays: 90,
        recommendedDays: 365,
      },
      {
        classId: 'sales.documents',
        moduleId: 'sales',
        settingKey: 'sales.retention.commercialRecordsDays',
        configName: 'retention.commercialRecordsDays',
        minDays: 1,
        recommendedDays: null,
      },
    ])
    expect(resolveRetentionConfigName('audit_logs', 'audit_logs.retention.actionLogDays')).toBe('retention.actionLogDays')
    expect(resolveRetentionConfigName('custom', 'plain_key')).toBe('plain_key')
  })

  it('enforces feature, org-scoped token, all-org, and cross-tenant guards in assertRetentionTenantAccess', () => {
    expect(() => assertRetentionTenantAccess(makeActor(), TENANT_A)).not.toThrow()
    expect(() => assertRetentionTenantAccess(makeActor({ isSuperAdmin: true, features: ['*'], tenantId: TENANT_A }), TENANT_B)).not.toThrow()

    expect(() => assertRetentionTenantAccess(makeActor({ features: ['privacy.requests.view'] }), TENANT_A)).toThrow()
    expect(() => assertRetentionTenantAccess(makeActor({ isApiKey: true, organizationId: ORG_A }), TENANT_A)).toThrow()
    expect(() => assertRetentionTenantAccess(makeActor({ allowedOrganizationIds: [ORG_A] }), TENANT_A)).toThrow()
    expect(() => assertRetentionTenantAccess(makeActor({ tenantId: TENANT_A }), TENANT_B)).toThrow()
  })

  it('round-trips per-tenant settings, unsets values, clears legacy fallback rows, invalidates cache, and isolates tenants', async () => {
    const store = createInMemoryConfigStore([
      {
        moduleId: 'sales',
        name: 'sales.retention.commercialRecordsDays',
        valueJson: 730,
        tenantId: TENANT_A,
        updatedAt: new Date('2026-12-10T10:00:00.000Z'),
      },
    ])

    // Prime moduleConfigService cache before updating retention settings
    expect(
      await runWithCacheTenant(TENANT_A, () =>
        store.moduleConfigService.getValue('sales', 'sales.retention.commercialRecordsDays', {
          scope: { tenantId: TENANT_A },
        }),
      ),
    ).toBe(730)
    expect(
      await runWithCacheTenant(null, () =>
        store.moduleConfigService.getValue('audit_logs', 'retention.actionLogDays', {
          scope: { tenantId: TENANT_A },
        }),
      ),
    ).toBeNull()

    const service = createPrivacyRetentionSettingsService({
      container: store.container,
      getModules: () => sampleModules,
    })

    const initial = await service.getSettings({ actor: makeActor(), tenantId: TENANT_A })
    expect(initial).toEqual({
      classes: [
        expect.objectContaining({ classId: 'audit_logs.action_logs', settingKey: 'audit_logs.retention.actionLogDays', days: null, minDays: 90 }),
        expect.objectContaining({ classId: 'sales.documents', settingKey: 'sales.retention.commercialRecordsDays', days: 730, minDays: 1 }),
      ],
      updatedAt: '2026-12-10T10:00:00.000Z',
    })

    const saved = await service.updateSettings({
      actor: makeActor(),
      tenantId: TENANT_A,
      days: {
        'audit_logs.retention.actionLogDays': 365,
        'sales.retention.commercialRecordsDays': null,
      },
      expectedUpdatedAt: initial.updatedAt,
    })
    expect(saved.updatedAt).not.toBeNull()
    expect(saved.updatedAt).not.toBe(initial.updatedAt)
    expect(saved.classes).toEqual([
      expect.objectContaining({ settingKey: 'audit_logs.retention.actionLogDays', days: 365 }),
      expect.objectContaining({ settingKey: 'sales.retention.commercialRecordsDays', days: null }),
    ])
    expect(store.execute).toHaveBeenCalledWith(
      'select pg_advisory_xact_lock(hashtext(?))',
      [`privacy_retention_settings:${TENANT_A}`],
    )

    // Module config cache was invalidated on commit so downstream readers observe updated values immediately
    expect(
      await runWithCacheTenant(null, () =>
        store.moduleConfigService.getValue('audit_logs', 'retention.actionLogDays', {
          scope: { tenantId: TENANT_A },
        }),
      ),
    ).toBe(365)
    expect(
      await runWithCacheTenant(TENANT_A, () =>
        store.moduleConfigService.getValue('sales', 'sales.retention.commercialRecordsDays', {
          scope: { tenantId: TENANT_A },
        }),
      ),
    ).toBeNull()

    // Legacy fallback row cleared so sales handler does not resurrect 730
    const legacyRow = store.rows.find((r) => r.name === 'sales.retention.commercialRecordsDays')
    expect(legacyRow?.valueJson).toBeNull()

    // Tenant B remains completely unset and isolated
    const tenantB = await service.getEffectiveTenantSettings(TENANT_B)
    expect(tenantB.updatedAt).toBeNull()
    expect(tenantB.classes.every((c) => c.days === null)).toBe(true)
  })

  it('enforces the 90-day action-log floor and rejects unknown keys / invalid values with 422', async () => {
    const store = createInMemoryConfigStore()
    const service = createPrivacyRetentionSettingsService({
      container: store.container,
      getModules: () => sampleModules,
    })

    for (const invalidValue of [1, 89, 90.5, -1, -10]) {
      let caught: unknown
      try {
        await service.updateSettings({
          actor: makeActor(),
          tenantId: TENANT_A,
          days: { 'audit_logs.retention.actionLogDays': invalidValue },
          expectedUpdatedAt: OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION,
        })
      } catch (err) {
        caught = err
      }
      expect(isPrivacyRequestError(caught)).toBe(true)
      if (isPrivacyRequestError(caught)) {
        expect(caught.status).toBe(422)
        expect(caught.code).toBe('validation_failed')
        expect(caught.details?.fieldErrors).toHaveProperty(['audit_logs.retention.actionLogDays'])
      }
    }

    // Unknown setting key rejected
    let unknownErr: unknown
    try {
      await service.updateSettings({
        actor: makeActor(),
        tenantId: TENANT_A,
        days: { 'nonexistent.retention.days': 30 },
        expectedUpdatedAt: OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION,
      })
    } catch (err) {
      unknownErr = err
    }
    expect(isPrivacyRequestError(unknownErr)).toBe(true)
    if (isPrivacyRequestError(unknownErr)) {
      expect(unknownErr.status).toBe(422)
      expect(unknownErr.details?.fieldErrors).toHaveProperty(['nonexistent.retention.days'])
    }

    // Exactly 90 days succeeds
    const ok = await service.updateSettings({
      actor: makeActor(),
      tenantId: TENANT_A,
      days: { 'audit_logs.retention.actionLogDays': 90 },
      expectedUpdatedAt: OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION,
    })
    expect(ok.classes.find((c) => c.settingKey === 'audit_logs.retention.actionLogDays')?.days).toBe(90)
  })

  it('resolves installationDefaultDays from env and distinguishes null (inherit) from 0 (per-tenant opt-off)', async () => {
    const store = createInMemoryConfigStore()
    const defaultEnvService = createPrivacyRetentionSettingsService({
      container: store.container,
      getModules: () => sampleModules,
      env: {},
    })

    const initial = await defaultEnvService.getSettings({ actor: makeActor(), tenantId: TENANT_A })
    expect(initial.classes).toEqual([
      expect.objectContaining({
        classId: 'audit_logs.action_logs',
        days: null,
        installationDefaultDays: 365,
      }),
      expect.objectContaining({
        classId: 'sales.documents',
        days: null,
        installationDefaultDays: null,
      }),
    ])
    expect(privacyRetentionSettingsResponseSchema.parse(initial)).toEqual(initial)

    // Saving 0 persists explicit per-tenant opt-off and round-trips as 0 (not null)
    const optedOff = await defaultEnvService.updateSettings({
      actor: makeActor(),
      tenantId: TENANT_A,
      days: { 'audit_logs.retention.actionLogDays': 0 },
      expectedUpdatedAt: OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION,
    })
    expect(optedOff.classes.find((c) => c.settingKey === 'audit_logs.retention.actionLogDays')).toMatchObject({
      days: 0,
      installationDefaultDays: 365,
    })
    expect(privacyRetentionSettingsResponseSchema.parse(optedOff)).toEqual(optedOff)

    const reloadedOptOff = await defaultEnvService.getEffectiveTenantSettings(TENANT_A)
    expect(reloadedOptOff.classes.find((c) => c.settingKey === 'audit_logs.retention.actionLogDays')?.days).toBe(0)

    // Clearing back to null restores inheritance
    const inherited = await defaultEnvService.updateSettings({
      actor: makeActor(),
      tenantId: TENANT_A,
      days: { 'audit_logs.retention.actionLogDays': null },
      expectedUpdatedAt: optedOff.updatedAt,
    })
    expect(inherited.classes.find((c) => c.settingKey === 'audit_logs.retention.actionLogDays')?.days).toBeNull()

    // Custom env and disabled env ('0') are reflected in installationDefaultDays
    const customEnvService = createPrivacyRetentionSettingsService({
      container: store.container,
      getModules: () => sampleModules,
      env: { OM_AUDIT_LOGS_ACTION_LOGS_RETENTION_DAYS: '14' },
    })
    const customSnap = await customEnvService.getEffectiveTenantSettings(TENANT_A)
    expect(customSnap.classes.find((c) => c.settingKey === 'audit_logs.retention.actionLogDays')?.installationDefaultDays).toBe(14)

    const disabledEnvService = createPrivacyRetentionSettingsService({
      container: store.container,
      getModules: () => sampleModules,
      env: { OM_AUDIT_LOGS_ACTION_LOGS_RETENTION_DAYS: '0' },
    })
    const disabledSnap = await disabledEnvService.getEffectiveTenantSettings(TENANT_A)
    expect(disabledSnap.classes.find((c) => c.settingKey === 'audit_logs.retention.actionLogDays')?.installationDefaultDays).toBeNull()
  })

  it('enforces optimistic locking for version-zero first save, stale version, gone record, and unique violations', async () => {
    const store = createInMemoryConfigStore()
    const service = createPrivacyRetentionSettingsService({
      container: store.container,
      getModules: () => sampleModules,
    })

    // Non-zero expected version when no rows exist -> 409 conflict
    await expect(
      service.updateSettings({
        actor: makeActor(),
        tenantId: TENANT_A,
        days: { 'sales.retention.commercialRecordsDays': 180 },
        expectedUpdatedAt: '2026-12-01T00:00:00.000Z',
      }),
    ).rejects.toMatchObject({ status: 409 })

    // First save with version-zero succeeds
    const first = await service.updateSettings({
      actor: makeActor(),
      tenantId: TENANT_A,
      days: { 'sales.retention.commercialRecordsDays': 180 },
      expectedUpdatedAt: OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION,
    })
    expect(first.updatedAt).not.toBeNull()

    // Second save still sending version-zero -> 409 conflict with currentUpdatedAt
    let secondErr: unknown
    try {
      await service.updateSettings({
        actor: makeActor(),
        tenantId: TENANT_A,
        days: { 'sales.retention.commercialRecordsDays': 365 },
        expectedUpdatedAt: OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION,
      })
    } catch (err) {
      secondErr = err
    }
    expect(isCrudHttpError(secondErr)).toBe(true)
    if (isCrudHttpError(secondErr)) {
      expect(secondErr.status).toBe(409)
      expect(secondErr.body).toEqual({
        error: 'record_modified',
        code: OPTIMISTIC_LOCK_CONFLICT_CODE,
        currentUpdatedAt: first.updatedAt,
        expectedUpdatedAt: OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION,
      })
    }

    // Matching updatedAt advances version; stale previous updatedAt conflicts
    const second = await service.updateSettings({
      actor: makeActor(),
      tenantId: TENANT_A,
      days: { 'sales.retention.commercialRecordsDays': 365 },
      expectedUpdatedAt: first.updatedAt,
    })
    expect(second.updatedAt).not.toBe(first.updatedAt)

    await expect(
      service.updateSettings({
        actor: makeActor(),
        tenantId: TENANT_A,
        days: { 'sales.retention.commercialRecordsDays': 500 },
        expectedUpdatedAt: first.updatedAt,
      }),
    ).rejects.toMatchObject({
      status: 409,
      body: {
        code: OPTIMISTIC_LOCK_CONFLICT_CODE,
        currentUpdatedAt: second.updatedAt,
        expectedUpdatedAt: first.updatedAt,
      },
    })

    // Unique-index violation on concurrent first insert maps cleanly to 409
    const freshStore = createInMemoryConfigStore()
    const freshService = createPrivacyRetentionSettingsService({
      container: freshStore.container,
      getModules: () => sampleModules,
    })
    freshStore.setNextFlush(async () => {
      freshStore.rows.push({
        id: '00000000-0000-4000-8000-000000009999',
        moduleId: 'sales',
        name: 'retention.commercialRecordsDays',
        valueJson: 90,
        tenantId: TENANT_A,
        organizationId: null,
        createdAt: new Date('2026-12-14T12:00:00.000Z'),
        updatedAt: new Date('2026-12-14T12:00:00.000Z'),
      })
      throw Object.assign(new Error('duplicate key'), {
        code: '23505',
        constraint: 'module_configs_scoped_unique',
      })
    })
    await expect(
      freshService.updateSettings({
        actor: makeActor(),
        tenantId: TENANT_A,
        days: { 'sales.retention.commercialRecordsDays': 180 },
        expectedUpdatedAt: OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION,
      }),
    ).rejects.toMatchObject({
      status: 409,
      body: {
        code: OPTIMISTIC_LOCK_CONFLICT_CODE,
        currentUpdatedAt: '2026-12-14T12:00:00.000Z',
        expectedUpdatedAt: OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION,
      },
    })
  })

  it('degrades reads to unset and fails writes with 503 configs_unavailable when optional configs module is absent or disabled', async () => {
    const emptyContainer = { hasRegistration: () => false, resolve: () => undefined } as unknown as AwilixContainer
    const absentService = createPrivacyRetentionSettingsService({
      container: emptyContainer,
      getModules: () => sampleModules,
    })

    const effective = await absentService.getEffectiveTenantSettings(TENANT_A)
    expect(effective.updatedAt).toBeNull()
    expect(effective.classes.every((c) => c.days === null)).toBe(true)

    const settings = await absentService.getSettings({ actor: makeActor(), tenantId: TENANT_A })
    expect(settings).toEqual(effective)

    await expect(
      absentService.updateSettings({
        actor: makeActor(),
        tenantId: TENANT_A,
        days: { 'audit_logs.retention.actionLogDays': 180 },
        expectedUpdatedAt: OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION,
      }),
    ).rejects.toMatchObject({ code: 'configs_unavailable', status: 503 })

    // Also respects disabled configs module in enabled-modules registry even when a container holds moduleConfigService
    const previousModules = tryGetModules()
    const store = createInMemoryConfigStore([
      {
        moduleId: 'audit_logs',
        name: 'retention.actionLogDays',
        valueJson: 365,
        tenantId: TENANT_A,
      },
    ])
    try {
      registerModules([{ id: 'privacy' }])
      const disabledService = createPrivacyRetentionSettingsService({
        container: store.container,
        getModules: () => sampleModules,
      })
      const disabledRead = await disabledService.getEffectiveTenantSettings(TENANT_A)
      expect(disabledRead.updatedAt).toBeNull()
      expect(disabledRead.classes.every((c) => c.days === null)).toBe(true)
      await expect(
        disabledService.updateSettings({
          actor: makeActor(),
          tenantId: TENANT_A,
          days: { 'audit_logs.retention.actionLogDays': 180 },
          expectedUpdatedAt: OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION,
        }),
      ).rejects.toMatchObject({ code: 'configs_unavailable', status: 503 })
    } finally {
      if (previousModules) registerModules(previousModules)
      else delete (globalThis as Record<string, unknown>).__openMercatoModulesRegistry__
    }
  })

  it('supports minimal ModuleConfigService getRecord fallback on reads while filtering out instance defaults', async () => {
    const legacyConfigService: Pick<ModuleConfigService, 'getRecord'> = {
      getRecord: jest.fn(async (moduleId: string, name: string): Promise<ModuleConfigRecord | null> => {
        if (moduleId === 'audit_logs' && name === 'retention.actionLogDays') {
          return {
            moduleId,
            name,
            value: 365,
            tenantId: null,
            organizationId: null,
            source: 'instance',
            createdAt: '2026-12-01T00:00:00.000Z',
            updatedAt: '2026-12-01T00:00:00.000Z',
          }
        }
        if (moduleId === 'sales' && name === 'retention.commercialRecordsDays') {
          return {
            moduleId,
            name,
            value: 180,
            tenantId: TENANT_A,
            organizationId: null,
            source: 'tenant',
            createdAt: '2026-12-10T00:00:00.000Z',
            updatedAt: '2026-12-10T00:00:00.000Z',
          }
        }
        return null
      }),
    }
    const container = {
      hasRegistration: (k: string) => k === 'moduleConfigService',
      resolve: (k: string) => (k === 'moduleConfigService' ? legacyConfigService : undefined),
    } as unknown as AwilixContainer
    const service = createPrivacyRetentionSettingsService({
      container,
      getModules: () => sampleModules,
    })

    const snap = await service.getEffectiveTenantSettings(TENANT_A)
    expect(snap.updatedAt).toBe('2026-12-10T00:00:00.000Z')
    expect(snap.classes).toEqual([
      expect.objectContaining({ settingKey: 'audit_logs.retention.actionLogDays', days: null }),
      expect.objectContaining({ settingKey: 'sales.retention.commercialRecordsDays', days: 180 }),
    ])
    await expect(
      service.updateSettings({
        actor: makeActor(),
        tenantId: TENANT_A,
        days: { 'sales.retention.commercialRecordsDays': 365 },
        expectedUpdatedAt: snap.updatedAt,
      }),
    ).rejects.toMatchObject({ code: 'configs_unavailable', status: 503 })
  })
})

describe('resolvePrivacyRetentionAccess & /api/privacy/settings route', () => {
  beforeEach(() => {
    jest.restoreAllMocks()
  })

  it('declares independent privacy.retention.manage metadata on GET and PUT', () => {
    expect(settingsMetadata).toEqual({
      GET: { requireAuth: true, requireFeatures: [PRIVACY_RETENTION_MANAGE_FEATURE] },
      PUT: { requireAuth: true, requireFeatures: [PRIVACY_RETENTION_MANAGE_FEATURE] },
    })
  })

  it('rejects org-scoped API keys, org-only roles, missing feature, and cross-tenant targets in resolvePrivacyRetentionAccess', async () => {
    const makeContainer = (opts: {
      isSuperAdmin?: boolean
      features?: string[]
      organizations?: string[] | null
      featureUnrestricted?: boolean
      allowedOrgs?: string[]
      tenantOrgs?: Array<{ id: string }>
    }) => {
      const rbac = {
        loadAcl: jest.fn(async () => ({
          isSuperAdmin: opts.isSuperAdmin ?? false,
          features: opts.features ?? [PRIVACY_RETENTION_MANAGE_FEATURE],
          organizations: opts.organizations !== undefined ? opts.organizations : null,
        })),
        resolveFeatureOrganizationAccess: jest.fn(async () => ({
          unrestricted: opts.featureUnrestricted ?? true,
          filterOrganizationIds: (candidates: ReadonlyArray<{ id: string }>) => {
            if (!opts.allowedOrgs) return candidates.map((c) => c.id)
            return candidates.filter((c) => opts.allowedOrgs!.includes(c.id)).map((c) => c.id)
          },
        })),
      }
      const em = {
        fork: () => em,
        getConnection: () => ({
          execute: jest.fn(async (sql: string) => {
            if (sql.includes('from organizations')) return opts.tenantOrgs ?? [{ id: ORG_A }, { id: ORG_B }]
            if (sql.includes('from tenants')) return [{ found: 1 }]
            return []
          }),
        }),
      }
      return {
        hasRegistration: (k: string) => k === 'rbacService' || k === 'em',
        resolve: (k: string) => (k === 'rbacService' ? rbac : em),
      } as unknown as AwilixContainer
    }

    // Missing auth -> 401
    expect(await accessMod.resolvePrivacyRetentionAccess(null)).toEqual({
      ok: false,
      code: 'unauthorized',
      status: 401,
    })

    // Missing feature -> 403 forbidden
    expect(
      await accessMod.resolvePrivacyRetentionAccess(
        { sub: USER_ID, tenantId: TENANT_A, orgId: ORG_A },
        { container: makeContainer({ features: ['privacy.requests.view'] }) },
      ),
    ).toEqual({
      ok: false,
      code: 'forbidden',
      status: 403,
      extra: { missingFeature: PRIVACY_RETENTION_MANAGE_FEATURE },
    })

    // Org-scoped API key -> 403 scope_forbidden
    expect(
      await accessMod.resolvePrivacyRetentionAccess(
        { sub: 'api_key:123', tenantId: TENANT_A, orgId: ORG_A, isApiKey: true },
        { container: makeContainer({ isSuperAdmin: true, features: ['*'], organizations: null }) },
      ),
    ).toEqual({ ok: false, code: 'scope_forbidden', status: 403 })

    // Org-only role -> 403 scope_forbidden
    expect(
      await accessMod.resolvePrivacyRetentionAccess(
        { sub: USER_ID, tenantId: TENANT_A, orgId: ORG_A },
        { container: makeContainer({ organizations: [ORG_A], featureUnrestricted: false, allowedOrgs: [ORG_A] }) },
      ),
    ).toEqual({ ok: false, code: 'scope_forbidden', status: 403 })

    // Feature-restricted even if ACL orgs null -> 403 scope_forbidden
    expect(
      await accessMod.resolvePrivacyRetentionAccess(
        { sub: USER_ID, tenantId: TENANT_A, orgId: ORG_A },
        { container: makeContainer({ organizations: null, featureUnrestricted: false, allowedOrgs: [ORG_A] }) },
      ),
    ).toEqual({ ok: false, code: 'scope_forbidden', status: 403 })

    // Cross-tenant non-superadmin -> 403 scope_forbidden
    expect(
      await accessMod.resolvePrivacyRetentionAccess(
        { sub: USER_ID, tenantId: TENANT_A, orgId: ORG_A },
        { container: makeContainer({}), requestedTenantId: TENANT_B },
      ),
    ).toEqual({ ok: false, code: 'scope_forbidden', status: 403 })

    // Tenant-wide non-superadmin with all-org access -> ok
    const allowed = await accessMod.resolvePrivacyRetentionAccess(
      { sub: USER_ID, tenantId: TENANT_A, orgId: ORG_A },
      { container: makeContainer({}) },
    )
    expect(allowed.ok).toBe(true)
    if (allowed.ok) {
      expect(allowed.ctx.tenantId).toBe(TENANT_A)
      expect(allowed.ctx.actor.allowedOrganizationIds).toBeNull()
    }
  })

  it('runs mutation guards and command execution on PUT /api/privacy/settings and surfaces 409 conflicts with no-store', async () => {
    const store = createInMemoryConfigStore()
    const afterSuccess = jest.fn(async () => {})
    const commandExecute = jest.fn(async (_id: string, { input }: { input: { actor: DataExitSubjectActor; tenantId: string; days: Record<string, number | null>; expectedUpdatedAt: string | null } }) => ({
      result: await service.updateSettings(input),
    }))
    const container = {
      hasRegistration: (k: string) =>
        k === PRIVACY_RETENTION_SETTINGS_SERVICE_DI_KEY || k === 'commandBus' || k === 'moduleConfigService',
      resolve: (k: string) => {
        if (k === PRIVACY_RETENTION_SETTINGS_SERVICE_DI_KEY) return service
        if (k === 'commandBus') return { execute: commandExecute }
        if (k === 'moduleConfigService') return store.moduleConfigService
        return undefined
      },
    } as unknown as AwilixContainer
    const service = createPrivacyRetentionSettingsService({
      container,
      getModules: () => [
        ...sampleModules,
        {
          id: 'archive',
          privacy: {
            dataClasses: [{
              id: 'archive.case_files',
              subjectKinds: [],
              tables: ['archive_case_files'],
              handler: 'archivePrivacyHandler',
              eraseMode: 'anonymize',
              capabilities: ['retention'],
              retentionSetting: 'archive.retention.caseFileDays',
              retentionMinDays: 183,
              retentionRecommendedDays: 365,
              labelKey: 'archive.privacy.classes.case_files',
            }],
          },
        },
      ],
    })

    const staffCtx = {
      auth: { sub: USER_ID, tenantId: TENANT_A, orgId: ORG_A },
      container,
      em: store.em,
      rbac: {} as accessMod.RbacLike,
      actor: makeActor(),
      tenantId: TENANT_A,
    }
    jest.spyOn(accessMod, 'resolvePrivacyRetentionRequest').mockResolvedValue({ ok: true, ctx: staffCtx })
    const guardSpy = jest.spyOn(accessMod, 'runPrivacyGuards').mockResolvedValue({
      ok: true,
      payload: { days: { 'audit_logs.retention.actionLogDays': 180 } },
      afterSuccess,
    })

    const getRes = await settingsGet(new Request('https://app.example.com/api/privacy/settings'))
    expect(getRes.status).toBe(200)
    expect(getRes.headers.get('cache-control')).toContain('no-store')
    const responseBody = await getRes.json()
    expect(responseBody).toMatchObject({
      updatedAt: null,
      classes: expect.arrayContaining([expect.objectContaining({
        classId: 'archive.case_files',
        minDays: 183,
        recommendedDays: 365,
        labelKey: 'archive.privacy.classes.case_files',
      })]),
    })

    for (const method of ['GET', 'PUT'] as const) {
      expect(settingsOpenApi.methods?.[method]?.responses?.find((response) => response.status === 200)?.schema)
        .toBe(privacyRetentionSettingsResponseSchema)
    }
    expect(privacyRetentionSettingsResponseSchema.parse(responseBody)).toEqual(responseBody)

    guardSpy.mockResolvedValueOnce({
      ok: true,
      payload: { days: { 'archive.retention.caseFileDays': 182 } },
      afterSuccess,
    })
    const belowFloor = await settingsPut(new Request('https://app.example.com/api/privacy/settings', {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        [OPTIMISTIC_LOCK_HEADER_NAME]: OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION,
      },
      body: JSON.stringify({ days: { 'archive.retention.caseFileDays': 182 } }),
    }))
    expect(belowFloor.status).toBe(422)
    expect(await belowFloor.json()).toMatchObject({
      fieldErrors: {
        'archive.retention.caseFileDays': ['Retention period must be at least 183 days or left unset.'],
      },
    })

    const putRes = await settingsPut(
      new Request('https://app.example.com/api/privacy/settings', {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          [OPTIMISTIC_LOCK_HEADER_NAME]: OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION,
        },
        body: JSON.stringify({ days: { 'audit_logs.retention.actionLogDays': 180 } }),
      }),
    )
    expect(putRes.status).toBe(200)
    expect(putRes.headers.get('cache-control')).toContain('no-store')
    expect(guardSpy).toHaveBeenCalledWith(
      staffCtx,
      expect.any(Request),
      expect.objectContaining({
        resourceKind: PRIVACY_RETENTION_SETTINGS_RESOURCE_KIND,
        resourceId: TENANT_A,
        operation: 'update',
        tenantId: TENANT_A,
        organizationId: null,
      }),
    )
    expect(commandExecute).toHaveBeenCalledWith('privacy.retention.settings.update', expect.anything())
    expect(afterSuccess).toHaveBeenCalledTimes(1)
    const savedBody = (await putRes.json()) as { updatedAt: string }
    expect(savedBody.updatedAt).toBeTruthy()

    // Stale header returns 409 optimistic_lock_conflict with no-store
    const conflictRes = await settingsPut(
      new Request('https://app.example.com/api/privacy/settings', {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          [OPTIMISTIC_LOCK_HEADER_NAME]: OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION,
        },
        body: JSON.stringify({ days: { 'audit_logs.retention.actionLogDays': 365 } }),
      }),
    )
    expect(conflictRes.status).toBe(409)
    expect(conflictRes.headers.get('cache-control')).toContain('no-store')
    expect(await conflictRes.json()).toEqual({
      error: 'record_modified',
      code: OPTIMISTIC_LOCK_CONFLICT_CODE,
      currentUpdatedAt: savedBody.updatedAt,
      expectedUpdatedAt: OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION,
    })

    // Blocked mutation guard stops the write
    guardSpy.mockResolvedValueOnce({
      ok: false,
      response: Response.json({ error: 'Blocked by guard', code: 'mutation_guard_rejected' }, { status: 422 }),
    })
    const blockedRes = await settingsPut(
      new Request('https://app.example.com/api/privacy/settings', {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          [OPTIMISTIC_LOCK_HEADER_NAME]: savedBody.updatedAt,
        },
        body: JSON.stringify({ days: { 'audit_logs.retention.actionLogDays': 365 } }),
      }),
    )
    expect(blockedRes.status).toBe(422)
    expect(blockedRes.headers.get('cache-control')).toContain('no-store')

    // Missing optional configs service returns 503 configs_unavailable with no-store
    const noConfigContainer = {
      hasRegistration: (k: string) => k === PRIVACY_RETENTION_SETTINGS_SERVICE_DI_KEY || k === 'commandBus',
      resolve: (k: string) => {
        if (k === PRIVACY_RETENTION_SETTINGS_SERVICE_DI_KEY) return noConfigService
        if (k === 'commandBus') {
          return {
            execute: async (_id: string, { input }: { input: { actor: DataExitSubjectActor; tenantId: string; days: Record<string, number | null>; expectedUpdatedAt: string | null } }) => ({
              result: await noConfigService.updateSettings(input),
            }),
          }
        }
        return undefined
      },
    } as unknown as AwilixContainer
    const noConfigService = createPrivacyRetentionSettingsService({
      container: noConfigContainer,
      getModules: () => sampleModules,
    })
    jest.spyOn(accessMod, 'resolvePrivacyRetentionRequest').mockResolvedValueOnce({
      ok: true,
      ctx: { ...staffCtx, container: noConfigContainer },
    })
    const unavailableRes = await settingsPut(
      new Request('https://app.example.com/api/privacy/settings', {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          [OPTIMISTIC_LOCK_HEADER_NAME]: OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION,
        },
        body: JSON.stringify({ days: { 'audit_logs.retention.actionLogDays': 180 } }),
      }),
    )
    expect(unavailableRes.status).toBe(503)
    expect(unavailableRes.headers.get('cache-control')).toContain('no-store')
    expect(await unavailableRes.json()).toMatchObject({ code: 'configs_unavailable' })
  })
})
