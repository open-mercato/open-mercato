import fs from 'node:fs'
import path from 'node:path'
import type { EntityManager } from '@mikro-orm/postgresql'
import { registerModules, tryGetModules } from '@open-mercato/shared/lib/modules/registry'
import type { Module } from '@open-mercato/shared/modules/registry'
import {
  stableScheduleUuid,
  type RetentionScheduleContainer,
  type RetentionScheduleRegistration,
  type RetentionScheduleTransactionOptions,
} from '@open-mercato/shared/lib/retention/schedule'
import de from '../../i18n/de.json'
import en from '../../i18n/en.json'
import es from '../../i18n/es.json'
import ko from '../../i18n/ko.json'
import pl from '../../i18n/pl.json'
import { registerCoreRetentionSchedules } from '../../lib/retention-schedules'
import configsUpgrades, { upgradeActions } from '../../upgrades'
import action from '../0.11.0-register-retention-schedules'

import auth from '@open-mercato/core/modules/auth/privacy'
import auditLogs from '@open-mercato/core/modules/audit_logs/privacy'
import messages from '@open-mercato/core/modules/messages/privacy'
import customerAccounts from '@open-mercato/core/modules/customer_accounts/privacy'
import integrations from '@open-mercato/core/modules/integrations/privacy'
import queryIndex from '@open-mercato/core/modules/query_index/privacy'
import pushNotifications from '@open-mercato/core/modules/push_notifications/privacy'
import progress from '@open-mercato/core/modules/progress/privacy'
import dataSync from '@open-mercato/core/modules/data_sync/privacy'
import syncExcel from '@open-mercato/core/modules/sync_excel/privacy'
import businessRules from '@open-mercato/core/modules/business_rules/privacy'
import communicationChannels from '@open-mercato/core/modules/communication_channels/privacy'
import paymentGateways from '@open-mercato/core/modules/payment_gateways/privacy'
import inboxOps from '@open-mercato/core/modules/inbox_ops/privacy'
import notifications from '@open-mercato/core/modules/notifications/privacy'
import attachments from '@open-mercato/core/modules/attachments/privacy'
import forms from '@open-mercato/core/modules/forms/privacy'
import webhooks from '../../../../../../webhooks/src/modules/webhooks/privacy'
import onboarding from '../../../../../../onboarding/src/modules/onboarding/privacy'
import aiAssistant from '@open-mercato/ai-assistant/modules/ai_assistant/privacy'

const LOCALES: Record<string, Record<string, string>> = { de, en, es, ko, pl }

const MODULE_PRIVACY = {
  auth,
  audit_logs: auditLogs,
  messages,
  customer_accounts: customerAccounts,
  integrations,
  query_index: queryIndex,
  push_notifications: pushNotifications,
  progress,
  data_sync: dataSync,
  sync_excel: syncExcel,
  business_rules: businessRules,
  communication_channels: communicationChannels,
  payment_gateways: paymentGateways,
  inbox_ops: inboxOps,
  notifications,
  attachments,
  forms,
  webhooks,
  onboarding,
  ai_assistant: aiAssistant,
} satisfies Record<string, NonNullable<Module['privacy']>>

const RETENTION_MODULE_IDS = Object.keys(MODULE_PRIVACY)

const EXPECTED_SCHEDULES = [
  {
    key: 'auth:retention-prune',
    sourceModule: 'auth',
    targetQueue: 'retention-prune',
    targetPayload: { module: 'auth' },
  },
  {
    key: 'audit_logs:retention-prune',
    sourceModule: 'audit_logs',
    targetQueue: 'retention-prune',
    targetPayload: { module: 'audit_logs' },
  },
  {
    key: 'messages:retention-prune',
    sourceModule: 'messages',
    targetQueue: 'retention-prune',
    targetPayload: { module: 'messages' },
  },
  {
    key: 'customer_accounts:cleanup-sessions',
    sourceModule: 'customer_accounts',
    targetQueue: 'customer-accounts-cleanup-sessions',
    targetPayload: {},
  },
  {
    key: 'customer_accounts:cleanup-tokens',
    sourceModule: 'customer_accounts',
    targetQueue: 'customer-accounts-cleanup-tokens',
    targetPayload: {},
  },
  {
    key: 'integrations:log-pruner',
    sourceModule: 'integrations',
    targetQueue: 'integration-log-pruner',
    targetPayload: {},
  },
  {
    key: 'integrations:credentials-pruner',
    sourceModule: 'integrations',
    targetQueue: 'integration-credentials-pruner',
    targetPayload: {},
  },
  {
    key: 'query_index:retention-prune',
    sourceModule: 'query_index',
    targetQueue: 'retention-prune',
    targetPayload: { module: 'query_index' },
  },
  {
    key: 'push_notifications:retention-prune',
    sourceModule: 'push_notifications',
    targetQueue: 'retention-prune',
    targetPayload: { module: 'push_notifications' },
  },
  {
    key: 'progress:retention-prune',
    sourceModule: 'progress',
    targetQueue: 'retention-prune',
    targetPayload: { module: 'progress' },
  },
  {
    key: 'data_sync:retention-prune',
    sourceModule: 'data_sync',
    targetQueue: 'retention-prune',
    targetPayload: { module: 'data_sync' },
  },
  {
    key: 'sync_excel:retention-prune',
    sourceModule: 'sync_excel',
    targetQueue: 'retention-prune',
    targetPayload: { module: 'sync_excel' },
  },
  {
    key: 'business_rules:retention-prune',
    sourceModule: 'business_rules',
    targetQueue: 'retention-prune',
    targetPayload: { module: 'business_rules' },
  },
  {
    key: 'communication_channels:retention-prune',
    sourceModule: 'communication_channels',
    targetQueue: 'retention-prune',
    targetPayload: { module: 'communication_channels' },
  },
  {
    key: 'payment_gateways:retention-prune',
    sourceModule: 'payment_gateways',
    targetQueue: 'retention-prune',
    targetPayload: { module: 'payment_gateways' },
  },
  {
    key: 'inbox_ops:retention-prune',
    sourceModule: 'inbox_ops',
    targetQueue: 'retention-prune',
    targetPayload: { module: 'inbox_ops' },
  },
  {
    key: 'notifications:retention-prune',
    sourceModule: 'notifications',
    targetQueue: 'retention-prune',
    targetPayload: { module: 'notifications' },
  },
  {
    key: 'attachments:retention-prune',
    sourceModule: 'attachments',
    targetQueue: 'retention-prune',
    targetPayload: { module: 'attachments' },
  },
  {
    key: 'forms:retention-purge',
    sourceModule: 'forms',
    targetQueue: 'forms-retention-purge',
    targetPayload: {},
  },
  {
    key: 'webhooks:retention-prune',
    sourceModule: 'webhooks',
    targetQueue: 'retention-prune',
    targetPayload: { module: 'webhooks' },
  },
  {
    key: 'onboarding:retention-prune',
    sourceModule: 'onboarding',
    targetQueue: 'retention-prune',
    targetPayload: { module: 'onboarding' },
  },
  {
    key: 'ai_assistant:retention-prune',
    sourceModule: 'ai_assistant',
    targetQueue: 'retention-prune',
    targetPayload: { module: 'ai_assistant' },
  },
] as const

type StoredScheduleRow = RetentionScheduleRegistration & { isEnabled: boolean }

function createSchedulerHarness() {
  const rows = new Map<string, StoredScheduleRow>()
  const register = jest.fn(
    async (
      registration: RetentionScheduleRegistration & { isEnabled?: boolean },
      _options?: RetentionScheduleTransactionOptions,
    ) => {
      const existing = rows.get(registration.id)
      // Mirrors SchedulerService.register(): new rows default to enabled, while
      // omitted `isEnabled` preserves an existing schedule's administrative state.
      const nextIsEnabled =
        registration.isEnabled !== undefined
          ? registration.isEnabled
          : (existing?.isEnabled ?? true)
      rows.set(registration.id, { ...registration, isEnabled: nextIsEnabled })
    },
  )
  const container: RetentionScheduleContainer = {
    hasRegistration: (name: string) => name === 'schedulerService',
    resolve: jest.fn(() => ({ register })) as RetentionScheduleContainer['resolve'],
  }
  return { rows, register, container }
}

function buildModules(ids: string[]): Module[] {
  return ids.map((id) => ({ id, privacy: (MODULE_PRIVACY as Record<string, Module['privacy']>)[id] }))
}

describe('configs.register-retention-schedules upgrade action', () => {
  let previousModules: Module[] | null = null

  beforeEach(() => {
    previousModules = tryGetModules()
    jest.clearAllMocks()
  })

  afterEach(() => {
    registerModules(previousModules ?? [])
    previousModules = null
  })

  it('exports the action from configs/upgrades.ts with tenant scope and expected metadata', () => {
    expect(configsUpgrades).toBe(upgradeActions)
    expect(upgradeActions).toContain(action)
    expect(action).toMatchObject({
      id: 'configs.register-retention-schedules',
      version: '0.11.0',
      messageKey: 'configs.upgrades.retentionSchedules.message',
      ctaKey: 'configs.upgrades.retentionSchedules.cta',
      successKey: 'configs.upgrades.retentionSchedules.success',
      loadingKey: 'configs.upgrades.retentionSchedules.loading',
      scope: 'tenant',
    })
    expect(action.down).toBeUndefined()
  })

  it.each(Object.keys(LOCALES))(
    'provides non-empty translations in %s for all upgrade action keys',
    (locale) => {
      const dict = LOCALES[locale]
      const requiredKeys = [
        action.messageKey,
        action.ctaKey,
        action.successKey,
        action.loadingKey!,
      ]
      for (const key of requiredKeys) {
        expect(typeof dict[key]).toBe('string')
        expect(dict[key].trim().length).toBeGreaterThan(0)
      }
    },
  )

  it('registers schedules for all enabled core and external modules and forwards upgrade transaction options', async () => {
    registerModules(buildModules(['configs', ...RETENTION_MODULE_IDS]))
    const { rows, register, container } = createSchedulerHarness()
    const em = { marker: 'upgrade-tx' } as unknown as EntityManager
    const deferAfterCommit = jest.fn()

    await action.run({
      container: container as never,
      em,
      tenantId: '10000000-0000-4000-8000-000000000001',
      organizationId: '20000000-0000-4000-8000-000000000001',
      deferAfterCommit,
    })

    expect(register).toHaveBeenCalledTimes(EXPECTED_SCHEDULES.length)
    expect(rows.size).toBe(EXPECTED_SCHEDULES.length)

    for (const expected of EXPECTED_SCHEDULES) {
      const id = stableScheduleUuid(expected.key)
      const stored = rows.get(id)
      expect(stored).toMatchObject({
        id,
        scopeType: 'system',
        scheduleType: 'cron',
        scheduleValue: '0 3 * * *',
        timezone: 'UTC',
        targetType: 'queue',
        targetQueue: expected.targetQueue,
        targetPayload: expected.targetPayload,
        sourceType: 'module',
        sourceModule: expected.sourceModule,
        isEnabled: true,
      })
    }

    for (const [registration, txOptions] of register.mock.calls) {
      expect('isEnabled' in registration).toBe(false)
      expect(txOptions).toEqual({ em, afterCommit: deferAfterCommit })
    }
  })

  it('selectively registers only enabled modules and skips disabled ones', async () => {
    const enabledSubset = ['auth', 'integrations', 'query_index', 'notifications', 'forms', 'ai_assistant'] as const
    registerModules(buildModules(['configs', ...enabledSubset]))
    const { rows, register, container } = createSchedulerHarness()

    const summary = await registerCoreRetentionSchedules(container, {
      modules: buildModules(RETENTION_MODULE_IDS),
    })

    expect(summary.skippedModules).toEqual(
      RETENTION_MODULE_IDS.filter((id) => !(enabledSubset as readonly string[]).includes(id)),
    )
    expect(summary.unavailable).toEqual([])
    expect(summary.registered.map((item) => item.key)).toEqual([
      'auth:retention-prune',
      'integrations:log-pruner',
      'integrations:credentials-pruner',
      'query_index:retention-prune',
      'notifications:retention-prune',
      'forms:retention-purge',
      'ai_assistant:retention-prune',
    ])
    expect(register).toHaveBeenCalledTimes(summary.registered.length)
    for (const expected of EXPECTED_SCHEDULES) {
      const shouldExist = (enabledSubset as readonly string[]).includes(expected.sourceModule)
      expect(rows.has(stableScheduleUuid(expected.key))).toBe(shouldExist)
    }
  })

  it('skips all modules cleanly when none of the retention owners are enabled', async () => {
    registerModules(buildModules(['configs']))
    const { rows, register, container } = createSchedulerHarness()

    const summary = await registerCoreRetentionSchedules(container)

    expect(summary.registered).toEqual([])
    expect(summary.unavailable).toEqual([])
    expect(summary.skippedModules).toEqual([])
    expect(register).not.toHaveBeenCalled()
    expect(rows.size).toBe(0)
  })

  it('no-ops cleanly without resolving schedulerService when scheduler is unavailable', async () => {
    registerModules(buildModules(['configs', ...RETENTION_MODULE_IDS]))
    const resolve = jest.fn()
    const container: RetentionScheduleContainer = {
      hasRegistration: () => false,
      resolve: resolve as RetentionScheduleContainer['resolve'],
    }
    const em = { marker: 'upgrade-tx' } as unknown as EntityManager
    const deferAfterCommit = jest.fn()

    await expect(
      action.run({
        container: container as never,
        em,
        tenantId: '10000000-0000-4000-8000-000000000001',
        organizationId: '20000000-0000-4000-8000-000000000001',
        deferAfterCommit,
      }),
    ).resolves.toBeUndefined()

    const summary = await registerCoreRetentionSchedules(container)
    expect(summary.registered).toEqual([])
    expect(summary.skippedModules).toEqual([])
    expect(summary.unavailable).toHaveLength(EXPECTED_SCHEDULES.length)
    for (const item of summary.unavailable) {
      expect(item.registered).toBe(false)
      expect(item.reason).toBe('scheduler_unavailable')
    }
    expect(resolve).not.toHaveBeenCalled()
  })

  it('is idempotent on re-run and keeps administratively disabled schedules disabled', async () => {
    registerModules(buildModules(['configs', ...RETENTION_MODULE_IDS]))
    const { rows, register, container } = createSchedulerHarness()
    const em = { marker: 'upgrade-tx' } as unknown as EntityManager
    const deferAfterCommit = jest.fn()
    const runCtx = {
      container: container as never,
      em,
      tenantId: '10000000-0000-4000-8000-000000000001',
      organizationId: '20000000-0000-4000-8000-000000000001',
      deferAfterCommit,
    }

    await action.run(runCtx)
    const idsAfterFirstRun = Array.from(rows.keys()).sort()
    expect(idsAfterFirstRun).toHaveLength(EXPECTED_SCHEDULES.length)

    // Administrator disables schedules across both original and newly wired core modules
    const disabledKeys = new Set([
      'auth:retention-prune',
      'customer_accounts:cleanup-sessions',
      'query_index:retention-prune',
      'notifications:retention-prune',
      'attachments:retention-prune',
      'forms:retention-purge',
      'ai_assistant:retention-prune',
    ])
    for (const key of disabledKeys) {
      rows.get(stableScheduleUuid(key))!.isEnabled = false
    }

    // Re-running keeps deterministic IDs, creates no duplicates, and preserves disabled state
    await action.run(runCtx)

    expect(Array.from(rows.keys()).sort()).toEqual(idsAfterFirstRun)
    expect(rows.size).toBe(EXPECTED_SCHEDULES.length)
    for (const expected of EXPECTED_SCHEDULES) {
      const shouldBeEnabled = !disabledKeys.has(expected.key)
      expect(rows.get(stableScheduleUuid(expected.key))?.isEnabled).toBe(shouldBeEnabled)
    }
    for (const [registration] of register.mock.calls) {
      expect('isEnabled' in registration).toBe(false)
    }
  })

  it('omits transaction options when deferAfterCommit is not supplied', async () => {
    registerModules(buildModules(['configs', 'auth']))
    const { register, container } = createSchedulerHarness()
    const em = { marker: 'upgrade-tx' } as unknown as EntityManager

    await action.run({
      container: container as never,
      em,
      tenantId: '10000000-0000-4000-8000-000000000001',
      organizationId: '20000000-0000-4000-8000-000000000001',
    })

    expect(register).toHaveBeenCalledTimes(1)
    expect(register.mock.calls[0][1]).toBeUndefined()
  })

  it('does not import owner retention implementations or entities', () => {
    const registrarPath = path.resolve(__dirname, '../../lib/retention-schedules.ts')
    const filesToCheck = [
      registrarPath,
      path.resolve(__dirname, '../0.11.0-register-retention-schedules.ts'),
      path.resolve(__dirname, '../../upgrades.ts'),
    ]
    const ownerImportPattern = /modules\/[a-z0-9_]+\/(?:data\/entities|lib\/retention)/
    for (const file of filesToCheck) {
      const source = fs.readFileSync(file, 'utf8')
      expect(ownerImportPattern.test(source)).toBe(false)
    }
  })
})
