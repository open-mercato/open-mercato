import { randomUUID } from 'node:crypto'
import { expect, test as base } from '@playwright/test'
import type { EntityManager } from '@mikro-orm/postgresql'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { resolveAppRoot } from '@open-mercato/core/helpers/integration/appRoot'
import { importFromAppRuntime } from '@open-mercato/core/helpers/integration/appRuntime'
import { DEFAULT_CREDENTIALS } from '@open-mercato/core/helpers/integration/auth'
import { deleteBusinessRuleIfExists } from '@open-mercato/core/helpers/integration/businessRulesFixtures'
import { expectId, getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { withNextRuntime } from '@open-mercato/core/helpers/integration/nextRuntime'
import {
  buildBusinessRulePayload,
  type ExecutionRuleEntry,
} from './helpers/businessRulesApi'

export const integrationMeta = {
  dependsOnModules: ['business_rules'],
}

const RULES_PATH = '/api/business_rules/rules'
const EXECUTE_PATH = '/api/business_rules/execute'
const LOGS_PATH = '/api/business_rules/logs'

type ContainerModule = typeof import('@open-mercato/shared/lib/di/container')
type RuleEngineModule = typeof import('@open-mercato/core/modules/business_rules/lib/rule-engine')

type WorkerRuntime = {
  createContainer: ContainerModule['createRequestContainer']
  executeRuleById: RuleEngineModule['executeRuleById']
  resolveBusinessRuleRbacService: RuleEngineModule['resolveBusinessRuleRbacService']
}

const test = base.extend<object, { workerRuntime: WorkerRuntime }>({
  workerRuntime: [
    async ({}, use) => {
      const [
        { bootstrapFromAppRoot },
        { createRequestContainer },
        ruleEngineModule,
      ] = await Promise.all([
        importFromAppRuntime<typeof import('@open-mercato/shared/lib/bootstrap/dynamicLoader')>(
          '@open-mercato/shared/lib/bootstrap/dynamicLoader',
        ),
        importFromAppRuntime<ContainerModule>('@open-mercato/shared/lib/di/container'),
        importFromAppRuntime<RuleEngineModule>(
          '@open-mercato/core/modules/business_rules/lib/rule-engine',
        ),
      ])
      await withNextRuntime(async () => {
        await bootstrapFromAppRoot(resolveAppRoot())
        await use({
          createContainer: createRequestContainer,
          executeRuleById: ruleEngineModule.executeRuleById,
          resolveBusinessRuleRbacService: ruleEngineModule.resolveBusinessRuleRbacService,
        })
      })
    },
    { scope: 'worker', timeout: 120_000 },
  ],
})

function readTokenEmail(token: string): string | null {
  try {
    const parts = token.split('.')
    if (parts.length < 2) return null
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString()) as { email?: unknown }
    return typeof payload.email === 'string' && payload.email.length > 0 ? payload.email : null
  } catch {
    return null
  }
}

test.describe('TC-BR-TEMPLATE-001: Business rules template context isolation', () => {
  test('isolates runtime dependencies from template interpolation via HTTP execute endpoints', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const adminEmail = readTokenEmail(adminToken) ?? DEFAULT_CREDENTIALS.admin.email
    expect(adminEmail, 'admin token should include email').toBeTruthy()

    const stamp = Date.now()
    const entityType = `QaTplIso${stamp}`
    const entityId = randomUUID()
    let actionRuleId: string | null = null
    let emProbeRuleId: string | null = null
    let rbacProbeRuleId: string | null = null
    let dataTemplateRuleId: string | null = null

    try {
      // Rule 1: legitimate {{user.email}} condition + actions referencing both allowed and blocked template keys
      const createActionRuleRes = await apiRequest(request, 'POST', RULES_PATH, {
        token: adminToken,
        data: buildBusinessRulePayload(`${stamp}_ACT`, {
          ruleId: `QA_TPL_ISO_ACT_${stamp}`,
          ruleName: `QA Template Isolation Action ${stamp}`,
          ruleType: 'ACTION',
          entityType,
          eventType: 'beforeSave',
          conditionExpression: {
            operator: 'AND',
            rules: [
              { field: 'status', operator: '=', value: 'ACTIVE' },
              { field: 'actorEmail', operator: '=', value: '{{user.email}}' },
            ],
          },
          successActions: [
            {
              type: 'LOG',
              config: {
                level: 'info',
                message: 'Order {{data.orderNumber}} by {{user.email}} on {{entityId}} | {{em.driver.connection.options.clientUrl}} | {{rbacService.em.driver.connection.options.clientUrl}}',
              },
            },
            {
              type: 'SET_FIELD',
              config: {
                field: 'blockedValue',
                value: '{{em.driver.connection.options.clientUrl}}',
              },
            },
            {
              type: 'CALL_WEBHOOK',
              config: {
                url: 'https://hooks.example.com/{{data.orderNumber}}/{{em.driver.connection.options.clientUrl}}',
                method: 'POST',
              },
            },
          ],
        }),
      })
      expect(createActionRuleRes.status(), 'create action rule').toBe(201)
      actionRuleId = expectId((await readJsonSafe<{ id?: string }>(createActionRuleRes))?.id, 'action rule id')

      // Rule 2: condition probing {{em.driver.connection.options.clientUrl}}
      const createEmProbeRes = await apiRequest(request, 'POST', RULES_PATH, {
        token: adminToken,
        data: buildBusinessRulePayload(`${stamp}_EM`, {
          ruleId: `QA_TPL_ISO_EM_${stamp}`,
          ruleName: `QA Template Isolation EM Probe ${stamp}`,
          ruleType: 'GUARD',
          entityType,
          eventType: 'beforeSave',
          conditionExpression: {
            field: 'probe',
            operator: '=',
            value: '{{em.driver.connection.options.clientUrl}}',
          },
        }),
      })
      expect(createEmProbeRes.status(), 'create em probe rule').toBe(201)
      emProbeRuleId = expectId((await readJsonSafe<{ id?: string }>(createEmProbeRes))?.id, 'em probe rule id')

      // Rule 3: condition probing {{rbacService.em.driver.connection.options.clientUrl}}
      const createRbacProbeRes = await apiRequest(request, 'POST', RULES_PATH, {
        token: adminToken,
        data: buildBusinessRulePayload(`${stamp}_RBAC`, {
          ruleId: `QA_TPL_ISO_RBAC_${stamp}`,
          ruleName: `QA Template Isolation RBAC Probe ${stamp}`,
          ruleType: 'GUARD',
          entityType,
          eventType: 'beforeSave',
          conditionExpression: {
            field: 'probe',
            operator: '=',
            value: '{{rbacService.em.driver.connection.options.clientUrl}}',
          },
        }),
      })
      expect(createRbacProbeRes.status(), 'create rbac probe rule').toBe(201)
      rbacProbeRuleId = expectId((await readJsonSafe<{ id?: string }>(createRbacProbeRes))?.id, 'rbac probe rule id')

      // Rule 4: condition referencing {{data.expected}} against input data.marker
      const createDataTemplateRes = await apiRequest(request, 'POST', RULES_PATH, {
        token: adminToken,
        data: buildBusinessRulePayload(`${stamp}_DATA`, {
          ruleId: `QA_TPL_ISO_DATA_${stamp}`,
          ruleName: `QA Template Isolation Data Condition ${stamp}`,
          ruleType: 'GUARD',
          entityType,
          eventType: 'beforeSave',
          conditionExpression: {
            field: 'marker',
            operator: '=',
            value: '{{data.expected}}',
          },
        }),
      })
      expect(createDataTemplateRes.status(), 'create data template rule').toBe(201)
      dataTemplateRuleId = expectId((await readJsonSafe<{ id?: string }>(createDataTemplateRes))?.id, 'data template rule id')

      // Execute all matching rules via POST /api/business_rules/execute
      const execRes = await apiRequest(request, 'POST', EXECUTE_PATH, {
        token: adminToken,
        data: {
          entityType,
          eventType: 'beforeSave',
          entityId,
          data: {
            status: 'ACTIVE',
            orderNumber: 'ORD-500',
            actorEmail: adminEmail,
            marker: 'ready',
            expected: 'ready',
            probe: null,
          },
        },
      })
      expect(execRes.status(), 'POST /api/business_rules/execute should return 200').toBe(200)
      const execBody = await readJsonSafe<{
        allowed?: boolean
        executedRules?: ExecutionRuleEntry[]
      }>(execRes)

      const actionEntry = execBody?.executedRules?.find((entry) => entry.ruleId === `QA_TPL_ISO_ACT_${stamp}`)
      const emProbeEntry = execBody?.executedRules?.find((entry) => entry.ruleId === `QA_TPL_ISO_EM_${stamp}`)
      const rbacProbeEntry = execBody?.executedRules?.find((entry) => entry.ruleId === `QA_TPL_ISO_RBAC_${stamp}`)
      const dataTemplateEntry = execBody?.executedRules?.find((entry) => entry.ruleId === `QA_TPL_ISO_DATA_${stamp}`)

      // Legitimate {{user.email}} condition matched and all actions succeeded
      expect(actionEntry?.conditionResult).toBe(true)
      expect(actionEntry?.actionsExecuted?.success).toBe(true)
      expect(actionEntry?.actionsExecuted?.results).toHaveLength(3)
      expect(actionEntry?.actionsExecuted?.results?.every((r) => r.success)).toBe(true)

      // Blocked runtime template keys resolved to undefined (which equals null under loose rule equality)
      expect(emProbeEntry?.conditionResult).toBe(true)
      expect(rbacProbeEntry?.conditionResult).toBe(true)

      // Allowlisted {{data.expected}} condition matched equal values on batch execute
      expect(dataTemplateEntry?.conditionResult).toBe(true)

      // Verify unequal {{data.expected}} returns false on batch execute
      const batchDataMismatchRes = await apiRequest(request, 'POST', EXECUTE_PATH, {
        token: adminToken,
        data: {
          entityType,
          eventType: 'beforeSave',
          entityId,
          data: {
            status: 'ACTIVE',
            orderNumber: 'ORD-500',
            actorEmail: adminEmail,
            marker: 'ready',
            expected: 'different',
            probe: null,
          },
        },
      })
      expect(batchDataMismatchRes.status()).toBe(200)
      const batchDataMismatchBody = await readJsonSafe<{ executedRules?: ExecutionRuleEntry[] }>(batchDataMismatchRes)
      const batchDataMismatchEntry = batchDataMismatchBody?.executedRules?.find(
        (entry) => entry.ruleId === `QA_TPL_ISO_DATA_${stamp}`,
      )
      expect(batchDataMismatchEntry?.conditionResult).toBe(false)

      // Verify equal and unequal {{data.expected}} via direct POST /api/business_rules/execute/[ruleId]
      const directDataMatchRes = await apiRequest(request, 'POST', `${EXECUTE_PATH}/${encodeURIComponent(dataTemplateRuleId)}`, {
        token: adminToken,
        data: {
          entityType,
          eventType: 'beforeSave',
          entityId,
          data: { marker: 'ready', expected: 'ready' },
        },
      })
      expect(directDataMatchRes.status()).toBe(200)
      const directDataMatchBody = await readJsonSafe<{ success?: boolean; conditionResult?: boolean }>(directDataMatchRes)
      expect(directDataMatchBody?.success).toBe(true)
      expect(directDataMatchBody?.conditionResult).toBe(true)

      const directDataMismatchRes = await apiRequest(request, 'POST', `${EXECUTE_PATH}/${encodeURIComponent(dataTemplateRuleId)}`, {
        token: adminToken,
        data: {
          entityType,
          eventType: 'beforeSave',
          entityId,
          data: { marker: 'ready', expected: 'different' },
        },
      })
      expect(directDataMismatchRes.status()).toBe(200)
      const directDataMismatchBody = await readJsonSafe<{ success?: boolean; conditionResult?: boolean }>(directDataMismatchRes)
      expect(directDataMismatchBody?.success).toBe(true)
      expect(directDataMismatchBody?.conditionResult).toBe(false)

      // Verify negative match on legitimate {{user.email}} via POST /api/business_rules/execute/[ruleId]
      const directMismatchRes = await apiRequest(request, 'POST', `${EXECUTE_PATH}/${encodeURIComponent(actionRuleId)}`, {
        token: adminToken,
        data: {
          entityType,
          eventType: 'beforeSave',
          entityId,
          data: {
            status: 'ACTIVE',
            orderNumber: 'ORD-500',
            actorEmail: 'someone-else@example.com',
          },
        },
      })
      expect(directMismatchRes.status()).toBe(200)
      const directMismatchBody = await readJsonSafe<{ success?: boolean; conditionResult?: boolean }>(directMismatchRes)
      expect(directMismatchBody?.success).toBe(true)
      expect(directMismatchBody?.conditionResult).toBe(false)

      // Verify non-null probe fails equality against blocked {{em.*}} via direct execute endpoint
      const directEmNonNullRes = await apiRequest(request, 'POST', `${EXECUTE_PATH}/${encodeURIComponent(emProbeRuleId)}`, {
        token: adminToken,
        data: {
          entityType,
          eventType: 'beforeSave',
          entityId,
          data: { probe: 'postgres' },
        },
      })
      expect(directEmNonNullRes.status()).toBe(200)
      const directEmNonNullBody = await readJsonSafe<{ success?: boolean; conditionResult?: boolean }>(directEmNonNullRes)
      expect(directEmNonNullBody?.success).toBe(true)
      expect(directEmNonNullBody?.conditionResult).toBe(false)

      // Verify execution log does not contain any database connection URI
      if (actionEntry?.logId) {
        const logDetailRes = await apiRequest(request, 'GET', `${LOGS_PATH}/${encodeURIComponent(actionEntry.logId)}`, {
          token: adminToken,
        })
        expect(logDetailRes.status()).toBe(200)
        const logText = await logDetailRes.text()
        expect(logText).not.toMatch(/postgres(?:ql)?:\/\//i)
      }
    } finally {
      await deleteBusinessRuleIfExists(request, adminToken, actionRuleId)
      await deleteBusinessRuleIfExists(request, adminToken, emProbeRuleId)
      await deleteBusinessRuleIfExists(request, adminToken, rbacProbeRuleId)
      await deleteBusinessRuleIfExists(request, adminToken, dataTemplateRuleId)
    }
  })

  test('does not interpolate live DI EntityManager or rbacService properties into action results', async ({
    request,
    workerRuntime,
  }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const { tenantId, organizationId, userId: adminUserId } = getTokenScope(adminToken)
    const adminEmail = readTokenEmail(adminToken) ?? DEFAULT_CREDENTIALS.admin.email
    expect(tenantId).toBeTruthy()
    expect(organizationId).toBeTruthy()
    expect(adminEmail).toBeTruthy()

    const stamp = Date.now()
    const entityType = `QaTplDi${stamp}`
    const entityId = randomUUID()
    let ruleId: string | null = null

    try {
      const createRes = await apiRequest(request, 'POST', RULES_PATH, {
        token: adminToken,
        data: buildBusinessRulePayload(`${stamp}_DI`, {
          ruleId: `QA_TPL_DI_${stamp}`,
          ruleName: `QA Template DI Isolation ${stamp}`,
          ruleType: 'ACTION',
          entityType,
          eventType: 'beforeSave',
          conditionExpression: { field: 'status', operator: '=', value: 'ACTIVE' },
          successActions: [
            {
              type: 'LOG',
              config: {
                level: 'info',
                message: 'order={{data.orderNumber}} user={{user.email}} entity={{entityId}} rule={{ruleId}} blockedEm={{em.driver.connection.options.clientUrl}} blockedRbac={{rbacService.em.driver.connection.options.clientUrl}} blockedContainer={{container.resolve}}',
              },
            },
            {
              type: 'SHOW_ERROR',
              config: {
                message: 'Error for {{data.orderNumber}}: {{em.driver.connection.options.clientUrl}}',
              },
            },
            {
              type: 'SET_FIELD',
              config: {
                field: 'blockedField',
                value: '{{em.driver.connection.options.clientUrl}}',
              },
            },
            {
              type: 'SET_FIELD',
              config: {
                field: 'allowedField',
                value: '{{user.email}}',
              },
            },
            {
              type: 'CALL_WEBHOOK',
              config: {
                url: 'https://hooks.example.com/{{data.orderNumber}}/{{em.driver.connection.options.clientUrl}}',
                method: 'POST',
              },
            },
          ],
        }),
      })
      expect(createRes.status(), 'create DI isolation rule').toBe(201)
      ruleId = expectId((await readJsonSafe<{ id?: string }>(createRes))?.id, 'DI rule id')

      const container = await workerRuntime.createContainer()
      try {
        // Fork to keep rule-execution queries isolated from the worker container's shared identity map.
        const em = container.resolve<EntityManager>('em').fork()
        const rbacService = workerRuntime.resolveBusinessRuleRbacService(container.resolve.bind(container))

        const result = await workerRuntime.executeRuleById(
          em,
          {
            ruleId,
            entityType,
            entityId,
            eventType: 'beforeSave',
            data: { status: 'ACTIVE', orderNumber: 'ORD-777' },
            user: { id: adminUserId ?? undefined, email: adminEmail ?? undefined, role: 'admin' },
            tenantId: tenantId as string,
            organizationId: organizationId as string,
          },
          { rbacService },
        )

        expect(result.success).toBe(true)
        expect(result.conditionResult).toBe(true)
        expect(result.actionsExecuted?.success).toBe(true)

        const results = result.actionsExecuted?.results ?? []
        expect(results).toHaveLength(5)

        const logResult = results[0]?.result as { message?: string }
        expect(logResult?.message).toBe(
          `order=ORD-777 user=${adminEmail} entity=${entityId} rule=QA_TPL_DI_${stamp} blockedEm={{em.driver.connection.options.clientUrl}} blockedRbac={{rbacService.em.driver.connection.options.clientUrl}} blockedContainer={{container.resolve}}`,
        )

        const showErrorResult = results[1]?.result as { message?: string }
        expect(showErrorResult?.message).toBe('Error for ORD-777: {{em.driver.connection.options.clientUrl}}')

        const blockedSetFieldResult = results[2]?.result as { value?: unknown }
        expect(blockedSetFieldResult?.value).toBeUndefined()

        const allowedSetFieldResult = results[3]?.result as { value?: unknown }
        expect(allowedSetFieldResult?.value).toBe(adminEmail)

        const webhookResult = results[4]?.result as { url?: string }
        expect(webhookResult?.url).toBe('https://hooks.example.com/ORD-777/{{em.driver.connection.options.clientUrl}}')

        const serialized = JSON.stringify(results)
        expect(serialized).not.toMatch(/postgres(?:ql)?:\/\//i)
      } finally {
        await container.dispose()
      }
    } finally {
      await deleteBusinessRuleIfExists(request, adminToken, ruleId)
    }
  })
})
