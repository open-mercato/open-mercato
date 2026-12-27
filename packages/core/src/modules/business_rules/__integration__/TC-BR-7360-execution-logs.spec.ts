import { randomUUID } from 'node:crypto'
import { expect, test as base } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { resolveAppRoot } from '@open-mercato/core/helpers/integration/appRoot'
import { importFromAppRuntime } from '@open-mercato/core/helpers/integration/appRuntime'
import { login } from '@open-mercato/core/helpers/integration/auth'
import {
  createRoleFixture,
  deleteRoleIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { deleteBusinessRuleIfExists } from '@open-mercato/core/helpers/integration/businessRulesFixtures'
import {
  expectId,
  getTokenContext,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures'
import { withNextRuntime } from '@open-mercato/core/helpers/integration/nextRuntime'
import {
  buildBusinessRulePayload,
  type ExecutionRuleEntry,
} from './helpers/businessRulesApi'

export const integrationMeta = {
  dependsOnModules: ['business_rules', 'api_keys', 'auth'],
}

const API_KEYS_PATH = '/api/api_keys/keys'
const RULES_PATH = '/api/business_rules/rules'
const LOGS_PATH = '/api/business_rules/logs'

type ContainerModule = typeof import('@open-mercato/shared/lib/di/container')

type DetailedLogItem = {
  id: string
  ruleId?: string
  ruleName?: string
  ruleType?: string
  rule?: {
    id: string
    ruleId: string
    ruleName: string
    ruleType: string
    entityType: string
  } | null
  entityId: string
  entityType: string
  eventType?: string | null
  executionResult: 'SUCCESS' | 'FAILURE' | 'ERROR'
  errorMessage?: string | null
  inputContext?: { eventType?: string; data?: Record<string, unknown> } | null
  outputContext?: {
    conditionResult?: boolean
    actionsExecuted?: Array<{ type?: string; success?: boolean; error?: string }>
  } | null
}

const test = base.extend<object, { createContainer: ContainerModule['createRequestContainer'] }>({
  createContainer: [async ({}, use) => {
    const { bootstrapFromAppRoot } = await importFromAppRuntime<
      typeof import('@open-mercato/shared/lib/bootstrap/dynamicLoader')
    >('@open-mercato/shared/lib/bootstrap/dynamicLoader')
    await withNextRuntime(async () => {
      await bootstrapFromAppRoot(resolveAppRoot())
      const { createRequestContainer } = await importFromAppRuntime<ContainerModule>('@open-mercato/shared/lib/di/container')
      await use(createRequestContainer)
    })
  }, { scope: 'worker', timeout: 120_000 }],
})

test.describe('TC-BR-7360: Business rule execution logs show live rules, failed actions, eventType, and event entityId', () => {
  test('surfaces live rule info, marks failed actions as ERROR, exposes eventType, and renders accurately in /backend/logs', async ({ page, request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const { tenantId, organizationId } = getTokenContext(adminToken)
    expect(tenantId, 'admin token should carry a tenant').toBeTruthy()
    expect(organizationId, 'admin token should carry an organization').toBeTruthy()

    const stamp = Date.now()
    const entityType = `QaLog7360${stamp}`
    const failingRuleKey = `QA_LOG_FAIL_${stamp}`
    const failingRuleName = `QA Log Fail ${stamp}`
    const passingRuleKey = `QA_LOG_PASS_${stamp}`
    const passingRuleName = `QA Log Pass ${stamp}`
    const entityId = randomUUID()

    let profileRoleId: string | null = null
    let apiKeyId: string | null = null
    let failingRuleId: string | null = null
    let passingRuleId: string | null = null

    try {
      profileRoleId = await createRoleFixture(request, adminToken, {
        name: `QA TC-BR-7360 profile ${stamp}`,
        tenantId: tenantId || undefined,
      })
      await setRoleAclFeatures(request, adminToken, {
        roleId: profileRoleId,
        features: ['customers.people.view'],
        organizations: organizationId ? [organizationId] : null,
      })
      const apiKeyRes = await apiRequest(request, 'POST', API_KEYS_PATH, {
        token: adminToken,
        data: {
          name: `QA TC-BR-7360 key ${stamp}`,
          roles: [profileRoleId],
          organizationId,
        },
      })
      expect(apiKeyRes.status(), 'create api key profile').toBe(201)
      apiKeyId = expectId((await readJsonSafe<{ id?: string }>(apiKeyRes))?.id, 'api key id')

      const createFailRes = await apiRequest(request, 'POST', RULES_PATH, {
        token: adminToken,
        data: buildBusinessRulePayload(stamp, {
          ruleId: failingRuleKey,
          ruleName: failingRuleName,
          ruleType: 'ACTION',
          entityType,
          eventType: 'updated',
          conditionExpression: { field: 'status', operator: '=', value: 'ACTIVE' },
          successActions: [
            {
              type: 'CALL_OPEN_MERCATO',
              config: { endpoint: '/api/customers/people', method: 'GET', apiKeyId },
            },
          ],
        }),
      })
      expect(createFailRes.status(), 'create failing rule').toBe(201)
      failingRuleId = expectId((await readJsonSafe<{ id?: string }>(createFailRes))?.id, 'failing rule id')

      const createPassRes = await apiRequest(request, 'POST', RULES_PATH, {
        token: adminToken,
        data: buildBusinessRulePayload(`${stamp}_PASS`, {
          ruleId: passingRuleKey,
          ruleName: passingRuleName,
          ruleType: 'GUARD',
          entityType,
          eventType: 'updated',
          conditionExpression: { field: 'status', operator: '=', value: 'ACTIVE' },
          successActions: null,
        }),
      })
      expect(createPassRes.status(), 'create passing rule').toBe(201)
      passingRuleId = expectId((await readJsonSafe<{ id?: string }>(createPassRes))?.id, 'passing rule id')

      // Delete the API key profile so CALL_OPEN_MERCATO deterministically returns success: false
      const deleteKeyRes = await apiRequest(request, 'DELETE', `${API_KEYS_PATH}?id=${encodeURIComponent(apiKeyId)}`, {
        token: adminToken,
      })
      expect(deleteKeyRes.status(), 'delete api key profile').toBe(200)
      apiKeyId = null

      const execRes = await apiRequest(request, 'POST', '/api/business_rules/execute', {
        token: adminToken,
        data: {
          entityType,
          eventType: 'updated',
          entityId,
          data: { status: 'ACTIVE' },
        },
      })
      expect(execRes.status(), 'execute rules').toBe(200)
      const execBody = await readJsonSafe<{ executedRules?: ExecutionRuleEntry[] }>(execRes)
      const failedEntry = execBody?.executedRules?.find((entry) => entry.ruleId === failingRuleKey)
      const passedEntry = execBody?.executedRules?.find((entry) => entry.ruleId === passingRuleKey)
      expect(failedEntry?.conditionResult).toBe(true)
      expect(failedEntry?.actionsExecuted?.results?.[0]?.success).toBe(false)
      expect(typeof failedEntry?.logId).toBe('string')
      expect(passedEntry?.conditionResult).toBe(true)
      expect(typeof passedEntry?.logId).toBe('string')

      const failedLogId = failedEntry!.logId!

      // (a) + (b) List endpoint exposes both flat and nested rule fields, marks failed action as ERROR, and filters cleanly
      const errorListRes = await apiRequest(
        request,
        'GET',
        `${LOGS_PATH}?ruleId=${encodeURIComponent(failingRuleId)}&executionResult=ERROR`,
        { token: adminToken },
      )
      expect(errorListRes.status()).toBe(200)
      const errorListBody = await readJsonSafe<{ items?: DetailedLogItem[] }>(errorListRes)
      const errorItem = errorListBody?.items?.find((item) => item.id === failedLogId)
      expect(errorItem, 'failed action run should be returned by executionResult=ERROR').toBeTruthy()
      expect(errorItem?.ruleId).toBe(failingRuleId)
      expect(errorItem?.ruleName).toBe(failingRuleName)
      expect(errorItem?.ruleType).toBe('ACTION')
      expect(errorItem?.rule).toMatchObject({
        id: failingRuleId,
        ruleId: failingRuleKey,
        ruleName: failingRuleName,
        ruleType: 'ACTION',
        entityType,
      })
      expect(errorItem?.eventType).toBe('updated')
      expect(errorItem?.executionResult).toBe('ERROR')
      expect(errorItem?.errorMessage).toContain('CALL_OPEN_MERCATO')

      const successFilterRes = await apiRequest(
        request,
        'GET',
        `${LOGS_PATH}?ruleId=${encodeURIComponent(failingRuleId)}&executionResult=SUCCESS`,
        { token: adminToken },
      )
      expect(successFilterRes.status()).toBe(200)
      const successFilterBody = await readJsonSafe<{ items?: DetailedLogItem[] }>(successFilterRes)
      expect(successFilterBody?.items ?? []).toHaveLength(0)

      // (c) Detail endpoint exposes top-level eventType derived from inputContext.eventType
      const detailRes = await apiRequest(request, 'GET', `${LOGS_PATH}/${encodeURIComponent(failedLogId)}`, {
        token: adminToken,
      })
      expect(detailRes.status()).toBe(200)
      const detailBody = await readJsonSafe<DetailedLogItem>(detailRes)
      expect(detailBody?.eventType).toBe('updated')
      expect(detailBody?.executionResult).toBe('ERROR')
      expect(detailBody?.errorMessage).toContain('CALL_OPEN_MERCATO')
      expect(detailBody?.rule?.id).toBe(failingRuleId)

      // UI verification: /backend/logs list and /backend/logs/[id] detail
      await login(page, 'admin')
      await page.goto('/backend/logs', { waitUntil: 'domcontentloaded' })
      await page.locator('tbody tr').first().waitFor({ state: 'visible', timeout: 15_000 })

      const failingRow = page.locator('tbody tr', { hasText: failingRuleName })
      const passingRow = page.locator('tbody tr', { hasText: passingRuleName })
      await expect(failingRow, 'failing rule row should appear on /backend/logs').toBeVisible({ timeout: 15_000 })
      await expect(failingRow.getByRole('link', { name: failingRuleName })).toHaveAttribute(
        'href',
        `/backend/rules/${failingRuleId}`,
      )
      await expect(failingRow).not.toContainText(/Rule has been deleted|Reguła została usunięta/i)
      await expect(failingRow).toContainText(/Error|Błąd/i)
      await expect(failingRow).not.toContainText(/Success|Sukces/i)

      await expect(passingRow, 'passing rule row should appear on /backend/logs').toBeVisible({ timeout: 15_000 })
      await expect(passingRow.getByRole('link', { name: passingRuleName })).toHaveAttribute(
        'href',
        `/backend/rules/${passingRuleId}`,
      )
      await expect(passingRow).toContainText(/Success|Sukces/i)

      // Detail page checks (a), (b), (c)
      await failingRow.getByRole('link', { name: /Details|Szczegóły/i }).click()
      await page.waitForURL(new RegExp(`/backend/logs/${failedLogId}$`), { timeout: 15_000 })
      await expect(page.getByRole('link', { name: failingRuleName })).toHaveAttribute(
        'href',
        `/backend/rules/${failingRuleId}`,
      )
      const eventTypeTerm = page.locator('dt', { hasText: /Event Type|Typ zdarzenia/i })
      const eventTypeValue = eventTypeTerm.locator('xpath=following-sibling::dd[1]')
      await expect(eventTypeValue).toHaveText('updated')
      await expect(page.locator('pre', { hasText: 'CALL_OPEN_MERCATO' }).first()).toBeVisible()
    } finally {
      await deleteBusinessRuleIfExists(request, adminToken, failingRuleId)
      await deleteBusinessRuleIfExists(request, adminToken, passingRuleId)
      if (apiKeyId) {
        await apiRequest(request, 'DELETE', `${API_KEYS_PATH}?id=${encodeURIComponent(apiKeyId)}`, {
          token: adminToken,
        }).catch(() => undefined)
      }
      await deleteRoleIfExists(request, adminToken, profileRoleId)
    }
  })

  test('persists event payload id and entityId fallback through crud-rule-trigger instead of unknown', async ({ request, createContainer }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const { tenantId, organizationId } = getTokenContext(adminToken)
    expect(tenantId).toBeTruthy()
    expect(organizationId).toBeTruthy()

    const stamp = Date.now()
    const entityType = `qa.eventlog${stamp}`
    const ruleKey = `QA_EVENT_ID_${stamp}`
    const primaryRecordId = randomUUID()
    const fallbackEntityId = randomUUID()
    let ruleId: string | null = null

    try {
      const createRes = await apiRequest(request, 'POST', RULES_PATH, {
        token: adminToken,
        data: buildBusinessRulePayload(`${stamp}_EVT`, {
          ruleId: ruleKey,
          ruleName: `QA Event Entity ID ${stamp}`,
          ruleType: 'GUARD',
          entityType,
          eventType: 'updated',
          conditionExpression: { field: 'status', operator: '=', value: 'ACTIVE' },
          successActions: null,
        }),
      })
      expect(createRes.status(), 'create event rule').toBe(201)
      ruleId = expectId((await readJsonSafe<{ id?: string }>(createRes))?.id, 'event rule id')

      const { default: crudRuleTrigger } = await importFromAppRuntime<
        typeof import('../subscribers/crud-rule-trigger')
      >('@open-mercato/core/modules/business_rules/subscribers/crud-rule-trigger')
      const container = await createContainer()
      try {
        const ctx = {
          resolve: <T = unknown>(name: string) => container.resolve<T>(name),
          eventName: `${entityType}.updated`,
          tenantId: tenantId as string,
          organizationId: organizationId as string,
        }
        await crudRuleTrigger({ id: primaryRecordId, entityId: randomUUID(), status: 'ACTIVE' }, ctx)
        await crudRuleTrigger({ entityId: fallbackEntityId, status: 'ACTIVE' }, ctx)
      } finally {
        await container.dispose()
      }

      const logsRes = await apiRequest(
        request,
        'GET',
        `${LOGS_PATH}?ruleId=${encodeURIComponent(ruleId)}`,
        { token: adminToken },
      )
      expect(logsRes.status()).toBe(200)
      const logsBody = await readJsonSafe<{ items?: DetailedLogItem[] }>(logsRes)
      const entityIds = (logsBody?.items ?? []).map((item) => item.entityId)
      expect(entityIds).toContain(primaryRecordId)
      expect(entityIds).toContain(fallbackEntityId)
      expect(entityIds).not.toContain('unknown')
    } finally {
      await deleteBusinessRuleIfExists(request, adminToken, ruleId)
    }
  })
})
