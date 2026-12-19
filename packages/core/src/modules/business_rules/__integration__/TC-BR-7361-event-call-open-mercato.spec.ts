import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test as base } from '@playwright/test'
import type { EntityManager } from '@mikro-orm/postgresql'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { importFromAppRuntime } from '@open-mercato/core/helpers/integration/appRuntime'
import {
  createRoleFixture,
  deleteRoleIfExists,
  setRoleAclFeatures,
  setUserAclVisibility,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { deleteBusinessRuleIfExists } from '@open-mercato/core/helpers/integration/businessRulesFixtures'
import { createCompanyFixture, deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { expectId, getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { withNextRuntime } from '@open-mercato/core/helpers/integration/nextRuntime'
import type { createRequestContainer as CreateRequestContainerFn } from '@open-mercato/shared/lib/di/container'
import { eventScopeProvenanceVersion } from '@open-mercato/shared/lib/events/organization-scope'
import {
  buildBusinessRulePayload,
  cleanupBusinessRulesUser,
  createBusinessRulesUser,
  listRuleLogs,
  type LogListItem,
} from './helpers/businessRulesApi'

export const integrationMeta = {
  dependsOnModules: ['business_rules', 'customers', 'auth', 'api_keys'],
}

const currentDir = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(currentDir, '..', '..', '..', '..', '..', '..')
const appDir = path.join(repoRoot, 'apps', 'mercato')
const runtimeAppRoot = process.env.OM_TEST_APP_ROOT?.trim()
  ? path.resolve(process.env.OM_TEST_APP_ROOT.trim())
  : appDir

const BASE_URL = (process.env.BASE_URL || 'http://localhost:3000').replace(/\/$/, '')
const API_KEYS_PATH = '/api/api_keys/keys'
const PROFILE_ENDPOINT = '/api/customers/people'
const PROFILE_FEATURE = 'customers.people.view'
const CONFIGURATOR_FEATURES = [
  'business_rules.view',
  'business_rules.manage',
  'api_keys.view',
  'api_keys.create',
]

type EventsWorkerHandler = typeof import('@open-mercato/events/modules/events/workers/events.worker').default
type RuleEngineModule = typeof import('@open-mercato/core/modules/business_rules/lib/rule-engine')

type WorkerRuntime = {
  createContainer: typeof CreateRequestContainerFn
  eventsWorkerHandle: EventsWorkerHandler
  invalidateBusinessRuleDiscoveryCache: RuleEngineModule['invalidateBusinessRuleDiscoveryCache']
  resolveBusinessRuleDiscoveryCache: RuleEngineModule['resolveBusinessRuleDiscoveryCache']
  manifestPaths: string[]
}

const test = base.extend<object, { workerRuntime: WorkerRuntime }>({
  workerRuntime: [
    async ({}, use) => {
      const [
        { bootstrapFromAppRoot },
        { getApiRouteManifests },
        { createRequestContainer },
        eventsWorkerModule,
        ruleEngineModule,
      ] = await Promise.all([
        importFromAppRuntime<typeof import('@open-mercato/shared/lib/bootstrap/dynamicLoader')>(
          '@open-mercato/shared/lib/bootstrap/dynamicLoader',
        ),
        importFromAppRuntime<typeof import('@open-mercato/shared/modules/registry')>(
          '@open-mercato/shared/modules/registry',
        ),
        importFromAppRuntime<typeof import('@open-mercato/shared/lib/di/container')>(
          '@open-mercato/shared/lib/di/container',
        ),
        importFromAppRuntime<typeof import('@open-mercato/events/modules/events/workers/events.worker')>(
          '@open-mercato/events/modules/events/workers/events.worker',
        ),
        importFromAppRuntime<RuleEngineModule>(
          '@open-mercato/core/modules/business_rules/lib/rule-engine',
        ),
      ])
      await withNextRuntime(async () => {
        await bootstrapFromAppRoot(runtimeAppRoot)
        const manifestPaths = getApiRouteManifests().map((route) => (
          route.path.startsWith('/api/') ? route.path : `/api${route.path.startsWith('/') ? route.path : `/${route.path}`}`
        ).replace(/\/+$/, ''))
        await use({
          createContainer: createRequestContainer,
          eventsWorkerHandle: eventsWorkerModule.default,
          invalidateBusinessRuleDiscoveryCache: ruleEngineModule.invalidateBusinessRuleDiscoveryCache,
          resolveBusinessRuleDiscoveryCache: ruleEngineModule.resolveBusinessRuleDiscoveryCache,
          manifestPaths,
        })
      })
    },
    { scope: 'worker', timeout: 150_000 },
  ],
})

async function dispatchCompanyUpdatedEvent(
  workerRuntime: WorkerRuntime,
  input: { companyId: string; displayName: string; tenantId: string; organizationId: string },
): Promise<void> {
  const previousAppUrl = process.env.APP_URL
  process.env.APP_URL = BASE_URL
  const container = await workerRuntime.createContainer()
  try {
    const jobId = `tc-br-7361-${randomUUID()}`
    await workerRuntime.eventsWorkerHandle(
      {
        id: jobId,
        payload: {
          event: 'customers.company.updated',
          payload: { id: input.companyId, displayName: input.displayName },
          options: { tenantId: input.tenantId, organizationId: input.organizationId },
          scopeProvenance: eventScopeProvenanceVersion,
          targetSubscriberIds: ['business_rules:crud-rule-trigger'],
        },
        createdAt: new Date().toISOString(),
      },
      {
        jobId,
        attemptNumber: 1,
        queueName: 'events',
        resolve: container.resolve.bind(container),
        container,
      },
    )
  } finally {
    await container.dispose()
    if (previousAppUrl === undefined) delete process.env.APP_URL
    else process.env.APP_URL = previousAppUrl
  }
}

async function readLatestRuleLog(
  request: Parameters<typeof listRuleLogs>[0],
  token: string,
  ruleId: string,
  excludeIds: ReadonlySet<string> = new Set(),
): Promise<LogListItem | undefined> {
  const result = await listRuleLogs(
    request,
    token,
    `?ruleId=${encodeURIComponent(ruleId)}&sortField=executedAt&sortDir=desc&pageSize=20`,
  )
  expect(result.status, 'GET /api/business_rules/logs should return 200').toBe(200)
  return result.items.find((item) => !excludeIds.has(item.id))
}

test.describe('TC-BR-7361: CALL_OPEN_MERCATO fired by entity event in standalone events worker', () => {
  test('executes allowed endpoints and enforces #7320 and #11105 checks after bootstrapFromAppRoot', async ({
    request,
    workerRuntime,
  }) => {
    test.setTimeout(90_000)
    expect(
      workerRuntime.manifestPaths.length,
      'bootstrapFromAppRoot should register API route manifests without createApiDispatcher',
    ).toBeGreaterThan(0)
    expect(
      workerRuntime.manifestPaths,
      'excluded route must exist in the manifest so rejection proves #11105 enforcement rather than absence',
    ).toContain('/api/business_rules/execute')

    const adminToken = await getAuthToken(request, 'admin')
    const { organizationId, tenantId, userId: adminUserId } = getTokenScope(adminToken)
    expect(organizationId, 'admin token should include organizationId').toBeTruthy()
    expect(tenantId, 'admin token should include tenantId').toBeTruthy()

    const stamp = Date.now()
    let profileRoleId: string | null = null
    let apiKeyId: string | null = null
    let author: { token: string; roleId: string; userId: string } | null = null
    let companyId: string | null = null
    let allowedRuleId: string | null = null
    let excludedRuleId: string | null = null

    try {
      profileRoleId = await createRoleFixture(request, adminToken, {
        name: `QA TC-BR-7361 profile ${stamp}`,
        tenantId: tenantId || undefined,
      })
      await setRoleAclFeatures(request, adminToken, {
        roleId: profileRoleId,
        features: [PROFILE_FEATURE],
        organizations: [organizationId as string],
      })

      const apiKeyResponse = await apiRequest(request, 'POST', API_KEYS_PATH, {
        token: adminToken,
        data: {
          name: `QA TC-BR-7361 profile key ${stamp}`,
          roles: [profileRoleId],
          organizationId,
        },
      })
      expect(apiKeyResponse.status(), 'POST /api/api_keys/keys should return 201').toBe(201)
      apiKeyId = expectId((await readJsonSafe<{ id?: string }>(apiKeyResponse))?.id, 'api key id')

      author = await createBusinessRulesUser(request, adminToken, {
        email: `qa-tc-br-7361-author-${stamp}@example.com`,
        organizationId: organizationId as string,
        features: [...CONFIGURATOR_FEATURES, PROFILE_FEATURE],
        roleName: `QA TC-BR-7361 author ${stamp}`,
      })

      const createRuleResponse = await apiRequest(request, 'POST', '/api/business_rules/rules', {
        token: author.token,
        data: buildBusinessRulePayload(stamp, {
          ruleId: `TC_BR_7361_${stamp}`,
          ruleName: `QA Event Call OpenMercato ${stamp}`,
          ruleType: 'ACTION',
          entityType: 'customers.company',
          eventType: 'updated',
          conditionExpression: {
            operator: 'AND',
            rules: [{ field: 'id', operator: 'IS_NOT_EMPTY', value: null }],
          },
          successActions: [{
            type: 'CALL_OPEN_MERCATO',
            config: {
              endpoint: PROFILE_ENDPOINT,
              method: 'GET',
              apiKeyId,
            },
          }],
        }),
      })
      expect(createRuleResponse.status(), 'rule creation should succeed').toBe(201)
      allowedRuleId = expectId((await readJsonSafe<{ id?: string }>(createRuleResponse))?.id, 'rule id')

      companyId = await createCompanyFixture(request, adminToken, `QA 7361 Co ${stamp}`)

      // 1. Positive path: entity event handled by standalone events worker calls GET /api/customers/people.
      await dispatchCompanyUpdatedEvent(workerRuntime, {
        companyId,
        displayName: `QA 7361 Co ${stamp}`,
        tenantId: tenantId as string,
        organizationId: organizationId as string,
      })

      const successLog = await readLatestRuleLog(request, adminToken, allowedRuleId)
      expect(successLog, 'event-triggered rule run should write an execution log').toBeDefined()
      expect(successLog?.outputContext?.actionsExecuted).toEqual([
        expect.objectContaining({
          type: 'CALL_OPEN_MERCATO',
          success: true,
        }),
      ])

      // 2. #7320 check on event path: after revoking the author's grantable feature, execution fails closed.
      await setUserAclVisibility(request, adminToken, {
        userId: author.userId,
        features: CONFIGURATOR_FEATURES,
        organizations: null,
      })

      const revokedEntityId = randomUUID()
      await dispatchCompanyUpdatedEvent(workerRuntime, {
        companyId: revokedEntityId,
        displayName: `QA 7361 Revoked ${stamp}`,
        tenantId: tenantId as string,
        organizationId: organizationId as string,
      })

      const seenLogIds = new Set(successLog?.id ? [successLog.id] : [])
      const revokedLog = await readLatestRuleLog(request, adminToken, allowedRuleId, seenLogIds)
      expect(revokedLog, 'revoked-author event run should write an execution log').toBeDefined()
      expect(revokedLog?.outputContext?.actionsExecuted).toEqual([
        expect.objectContaining({
          type: 'CALL_OPEN_MERCATO',
          success: false,
          error: expect.stringContaining('cannot grant every role'),
        }),
      ])

      // 3. #11105 check on event path: pre-existing rule targeting an excluded endpoint stays refused.
      excludedRuleId = randomUUID()
      const container = await workerRuntime.createContainer()
      try {
        const em = container.resolve<EntityManager>('em').fork()
        const now = new Date()
        await em.execute(
          `insert into business_rules
            (id, rule_id, rule_name, description, rule_type, entity_type, event_type,
             condition_expression, success_actions, enabled, priority, version,
             tenant_id, organization_id, created_by, updated_by, created_at, updated_at, deleted_at)
           values (?, ?, ?, ?, 'ACTION', 'customers.company', 'updated',
                   ?::jsonb, ?::jsonb, true, 100, 1, ?, ?, ?, ?, ?, ?, null)`,
          [
            excludedRuleId,
            `TC_BR_7361_EXCL_${stamp}`,
            `QA Excluded Endpoint ${stamp}`,
            'Verifies #11105 exclusions hold on the entity-event worker path',
            JSON.stringify({
              operator: 'AND',
              rules: [{ field: 'id', operator: 'IS_NOT_EMPTY', value: null }],
            }),
            JSON.stringify([{
              type: 'CALL_OPEN_MERCATO',
              config: {
                endpoint: '/api/business_rules/execute',
                method: 'POST',
                apiKeyId,
              },
            }]),
            tenantId,
            organizationId,
            adminUserId ?? null,
            adminUserId ?? null,
            now,
            now,
          ],
        )
        const cache = workerRuntime.resolveBusinessRuleDiscoveryCache(container.resolve.bind(container))
        await workerRuntime.invalidateBusinessRuleDiscoveryCache(cache, tenantId as string, organizationId as string)
      } finally {
        await container.dispose()
      }

      const excludedEntityId = randomUUID()
      await dispatchCompanyUpdatedEvent(workerRuntime, {
        companyId: excludedEntityId,
        displayName: `QA 7361 Excluded ${stamp}`,
        tenantId: tenantId as string,
        organizationId: organizationId as string,
      })

      const excludedLog = await readLatestRuleLog(request, adminToken, excludedRuleId)
      expect(excludedLog, 'excluded-endpoint event run should write an execution log').toBeDefined()
      expect(excludedLog?.outputContext?.actionsExecuted).toEqual([
        expect.objectContaining({
          type: 'CALL_OPEN_MERCATO',
          success: false,
          error: expect.stringContaining('currently available /api/* endpoint'),
        }),
      ])
    } finally {
      const cleanupRuleIds = [allowedRuleId, excludedRuleId].filter((id): id is string => Boolean(id))
      if (cleanupRuleIds.length > 0) {
        const container = await workerRuntime.createContainer().catch(() => null)
        if (container) {
          try {
            const em = container.resolve<EntityManager>('em').fork()
            const placeholders = cleanupRuleIds.map(() => '?').join(', ')
            await em.execute(`delete from rule_execution_logs where rule_id in (${placeholders})`, cleanupRuleIds)
            if (excludedRuleId) {
              await em.execute('delete from business_rules where id = ?', [excludedRuleId])
              const cache = workerRuntime.resolveBusinessRuleDiscoveryCache(container.resolve.bind(container))
              await workerRuntime.invalidateBusinessRuleDiscoveryCache(cache, tenantId as string, organizationId as string)
            }
          } catch {
            // Keep executing remaining API teardown if direct DB cleanup fails.
          } finally {
            await container.dispose()
          }
        }
      }
      await deleteBusinessRuleIfExists(request, adminToken, allowedRuleId)
      await deleteEntityIfExists(request, adminToken, '/api/customers/companies', companyId)
      if (apiKeyId) {
        await apiRequest(request, 'DELETE', `${API_KEYS_PATH}?id=${encodeURIComponent(apiKeyId)}`, { token: adminToken }).catch(() => undefined)
      }
      await cleanupBusinessRulesUser(request, adminToken, author?.userId ?? null, author?.roleId ?? null)
      await deleteRoleIfExists(request, adminToken, profileRoleId)
    }
  })
})
