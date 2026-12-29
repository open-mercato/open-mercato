import { asFunction, asValue, createContainer } from 'awilix'
import { createAuditLogsRetentionProvider } from '@open-mercato/core/modules/audit_logs/di'
import { createAuthRetentionProvider } from '@open-mercato/core/modules/auth/di'
import { createCustomerAccountsRetentionProvider } from '@open-mercato/core/modules/customer_accounts/di'
import {
  databaseUsageRetentionProviderKey,
  type ModuleRetentionPolicyProvider,
} from '@open-mercato/shared/lib/db/retentionProvider'
import {
  registerDefaultCoreAccessLogResourceKinds,
  resetDefaultCoreAccessLogResourceKindsForTests,
} from '@open-mercato/shared/lib/db/accessLogCoreKinds'
import { createRetentionPolicyResolver } from '../retentionResolver'
import { DATABASE_USAGE_SHARED_MODULE_ID, type DatabaseUsageEntitySnapshot } from '../types'

function makeEntity(moduleId: string, exportName: string): DatabaseUsageEntitySnapshot {
  return {
    id: 'ent_aaaaaaaaaaaaaaaaaaaaaaaa',
    canonicalId: `${moduleId}.${exportName}@public.tbl`,
    entityName: `${moduleId}.${exportName}`,
    displayLabel: exportName,
    moduleId,
    moduleLabel: moduleId,
    ownerClaims: [moduleId],
    aliases: [],
    schemaName: 'public',
    tableName: 'tbl',
    qualifiedName: 'public.tbl',
    oid: 100,
    isPartitioned: false,
    partitionCount: 0,
    tableBytes: '100',
    indexBytes: '50',
    totalBytes: '150',
    estimatedRows: '10',
    estimateQuality: 'live_stats',
    missingRelation: false,
    source: 'package',
  }
}

function makeContainer(providers: Record<string, ModuleRetentionPolicyProvider>) {
  return {
    resolve: <T,>(key: string) => providers[key] as unknown as T,
  }
}

describe('createRetentionPolicyResolver & owning-module providers', () => {
  it('resolves verified audit_logs AccessLog (active) and ActionLog (active by default, custom window, and disabled when 0) policies', async () => {
    const provider = createAuditLogsRetentionProvider({
      AUDIT_LOGS_CORE_RETENTION_DAYS: '14',
      AUDIT_LOGS_NON_CORE_RETENTION_HOURS: '12',
      AUDIT_LOGS_ROTATE_INTERVAL_MS: '120000',
      AUDIT_LOGS_CORE_RESOURCE_KINDS_EXTRA: 'customers.person',
    })
    const resolve = createRetentionPolicyResolver({
      container: makeContainer({
        [databaseUsageRetentionProviderKey('audit_logs')]: provider,
      }),
      enabledModuleIds: new Set(['audit_logs']),
    })

    const accessPolicy = await resolve(makeEntity('audit_logs', 'AccessLog'))
    expect(accessPolicy.status).toBe('active')
    expect(accessPolicy.triggerKind).toBe('write_triggered')
    expect(accessPolicy.operatorRoute).toBe('/backend/audit-logs')
    expect(accessPolicy.effectiveRules?.[0]?.valueParams).toEqual({
      days: 14,
      kinds: 'auth.user, auth.role, customers.person',
    })
    expect(accessPolicy.effectiveRules?.[1]?.valueParams).toEqual({ hours: 12 })
    expect(accessPolicy.effectiveRules?.[2]?.valueParams).toEqual({ seconds: 120 })

    const actionPolicy = await resolve(makeEntity('audit_logs', 'ActionLog'))
    expect(actionPolicy.status).toBe('active')
    expect(actionPolicy.triggerKind).toBe('scheduled_worker')
    expect(actionPolicy.summaryKey).toBe('database_usage.retention.auditAction.summaryActive')
    expect(actionPolicy.summaryParams).toEqual({ days: 365 })
    expect(actionPolicy.effectiveRules?.[0]?.valueParams).toEqual({
      days: 365,
      envVar: 'OM_AUDIT_LOGS_ACTION_LOGS_RETENTION_DAYS',
    })

    const customResolve = createRetentionPolicyResolver({
      container: makeContainer({
        [databaseUsageRetentionProviderKey('audit_logs')]: createAuditLogsRetentionProvider({
          OM_AUDIT_LOGS_ACTION_LOGS_RETENTION_DAYS: '90',
        }),
      }),
      enabledModuleIds: new Set(['audit_logs']),
    })
    const customActionPolicy = await customResolve(makeEntity('audit_logs', 'ActionLog'))
    expect(customActionPolicy.status).toBe('active')
    expect(customActionPolicy.summaryParams).toEqual({ days: 90 })

    const disabledResolve = createRetentionPolicyResolver({
      container: makeContainer({
        [databaseUsageRetentionProviderKey('audit_logs')]: createAuditLogsRetentionProvider({
          OM_AUDIT_LOGS_ACTION_LOGS_RETENTION_DAYS: '0',
        }),
      }),
      enabledModuleIds: new Set(['audit_logs']),
    })
    const disabledActionPolicy = await disabledResolve(makeEntity('audit_logs', 'ActionLog'))
    expect(disabledActionPolicy.status).toBe('disabled')
    expect(disabledActionPolicy.triggerKind).toBe('none')
    expect(disabledActionPolicy.summaryKey).toBe('database_usage.retention.auditAction.summaryDisabled')
  })

  it('resolves customer_accounts CustomerUserSession (active) and auth Session (unsupported)', async () => {
    const resolve = createRetentionPolicyResolver({
      container: makeContainer({
        [databaseUsageRetentionProviderKey('customer_accounts')]: createCustomerAccountsRetentionProvider({
          CUSTOMER_SESSION_TTL_DAYS: '45',
          MAX_CUSTOMER_SESSIONS_PER_USER: '3',
        }),
        [databaseUsageRetentionProviderKey('auth')]: createAuthRetentionProvider(),
      }),
      enabledModuleIds: new Set(['customer_accounts', 'auth']),
    })

    const portalPolicy = await resolve(makeEntity('customer_accounts', 'CustomerUserSession'))
    expect(portalPolicy.status).toBe('active')
    expect(portalPolicy.triggerKind).toBe('scheduled_worker')
    expect(portalPolicy.effectiveRules?.[0]?.valueParams).toEqual({ days: 45 })
    expect(portalPolicy.effectiveRules?.[1]?.valueParams).toEqual({ count: 3 })

    const staffPolicy = await resolve(makeEntity('auth', 'Session'))
    expect(staffPolicy.status).toBe('unsupported')
    expect(staffPolicy.triggerKind).toBe('manual_only')
  })

  it('returns unsupported when provider is absent, module is disabled, or entity is shared', async () => {
    const resolve = createRetentionPolicyResolver({
      container: makeContainer({
        [databaseUsageRetentionProviderKey('audit_logs')]: createAuditLogsRetentionProvider(),
      }),
      enabledModuleIds: new Set(['catalog']),
    })

    // Disabled module even if DI token exists -> unsupported
    const disabled = await resolve(makeEntity('audit_logs', 'AccessLog'))
    expect(disabled.status).toBe('unsupported')

    // Absent provider -> unsupported
    const absent = await resolve(makeEntity('catalog', 'Product'))
    expect(absent.status).toBe('unsupported')

    // Shared bucket -> unsupported
    const shared = await resolve(makeEntity(DATABASE_USAGE_SHARED_MODULE_ID, 'SharedTable'))
    expect(shared.status).toBe('unsupported')
  })

  it('returns unavailable when provider throws or returns ownership mismatch, and strips non-internal routes', async () => {
    const throwingProvider: ModuleRetentionPolicyProvider = {
      moduleId: 'broken_mod',
      resolvePolicy() {
        throw new Error('provider exploded')
      },
    }
    const mismatchedProvider: ModuleRetentionPolicyProvider = {
      moduleId: 'other_mod',
      resolvePolicy() {
        return {
          status: 'active',
          moduleId: 'other_mod',
          canonicalEntityId: 'spoof_mod.Item',
          triggerKind: 'scheduled_worker',
          policySourceKey: 'x',
          summaryKey: 'y',
          guidanceKeys: [],
        }
      },
    }
    const unsafeRouteProvider: ModuleRetentionPolicyProvider = {
      moduleId: 'safe_mod',
      resolvePolicy() {
        return {
          status: 'disabled',
          moduleId: 'safe_mod',
          canonicalEntityId: 'safe_mod.Item',
          triggerKind: 'none',
          policySourceKey: 'database_usage.retention.source.none',
          summaryKey: 'database_usage.retention.unsupported.summary',
          guidanceKeys: [],
          operatorRoute: 'https://evil.example/steal',
        }
      },
    }

    const resolve = createRetentionPolicyResolver({
      container: makeContainer({
        [databaseUsageRetentionProviderKey('broken_mod')]: throwingProvider,
        [databaseUsageRetentionProviderKey('spoof_mod')]: mismatchedProvider,
        [databaseUsageRetentionProviderKey('safe_mod')]: unsafeRouteProvider,
      }),
      enabledModuleIds: new Set(['broken_mod', 'spoof_mod', 'safe_mod']),
    })

    expect((await resolve(makeEntity('broken_mod', 'Item'))).status).toBe('unavailable')
    expect((await resolve(makeEntity('spoof_mod', 'Item'))).status).toBe('unavailable')

    const disabledSafe = await resolve(makeEntity('safe_mod', 'Item'))
    expect(disabledSafe.status).toBe('disabled')
    expect(disabledSafe.operatorRoute).toBeNull()
  })

  it('soft-resolves providers from a real awilix container: absent → unsupported, construction failure → unavailable', async () => {
    const container = createContainer()
    container.register({
      [databaseUsageRetentionProviderKey('broken_mod')]: asFunction(() => {
        throw new Error('[internal] provider construction failed')
      }),
      [databaseUsageRetentionProviderKey('auth')]: asValue(createAuthRetentionProvider()),
    })

    const resolve = createRetentionPolicyResolver({
      container,
      enabledModuleIds: new Set(['broken_mod', 'missing_mod', 'auth']),
    })

    expect((await resolve(makeEntity('missing_mod', 'Item'))).status).toBe('unsupported')
    expect((await resolve(makeEntity('broken_mod', 'Item'))).status).toBe('unavailable')
    expect((await resolve(makeEntity('auth', 'Session'))).status).toBe('unsupported')
  })

  it('includes module-registered default core kinds in audit_logs AccessLog policy even when registered after provider creation', async () => {
    try {
      const provider = createAuditLogsRetentionProvider({
        AUDIT_LOGS_CORE_RETENTION_DAYS: '7',
        AUDIT_LOGS_NON_CORE_RETENTION_HOURS: '8',
        AUDIT_LOGS_ROTATE_INTERVAL_MS: '60000',
      })
      registerDefaultCoreAccessLogResourceKinds(['ai_assistant.mcp_tool_call'])
      const resolve = createRetentionPolicyResolver({
        container: makeContainer({
          [databaseUsageRetentionProviderKey('audit_logs')]: provider,
        }),
        enabledModuleIds: new Set(['audit_logs']),
      })

      const accessPolicy = await resolve(makeEntity('audit_logs', 'AccessLog'))
      expect(accessPolicy.effectiveRules?.[0]?.valueParams).toEqual({
        days: 7,
        kinds: 'auth.user, auth.role, ai_assistant.mcp_tool_call',
      })
    } finally {
      resetDefaultCoreAccessLogResourceKindsForTests()
    }
  })
})
