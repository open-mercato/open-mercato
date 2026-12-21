import { expect, test, type APIResponse } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { fillControlledInput } from '@open-mercato/core/helpers/integration/ui'
import {
  createBusinessRuleFixture,
  deleteBusinessRuleIfExists,
  deleteRuleSetIfExists,
} from '@open-mercato/core/helpers/integration/businessRulesFixtures'
import { deleteEntityByPathIfExists, expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  expectOperation,
  runCrudUndoRoundTrip,
  skipIfUndoTestsDisabled,
} from '@open-mercato/core/helpers/integration/undoHarness'
import { buildBusinessRulePayload } from './helpers/businessRulesApi'

export const integrationMeta = {
  dependsOnModules: ['business_rules', 'audit_logs', 'example'],
}

const rules = '/api/business_rules/rules'
const sets = '/api/business_rules/sets'

type AuditEntry = { id: string; commandId: string; resourceId: string }

async function createdId(response: APIResponse): Promise<string> {
  expect(response.status()).toBe(201)
  return expectId((await readJsonSafe<{ id: string }>(response))?.id, 'Expected a created record ID')
}

test.describe('TC-BR-11202: Business rule command history', () => {
  test('each rule, set and membership write returns the operation recorded in the audit log', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const stamp = crypto.randomUUID()
    const expected: AuditEntry[] = []
    const capture = '/api/example/qa-events?prefix=business_rules.'
    type Event = { event: string; payload: { id: string; tenantId: string; organizationId: string } }
    // Install the consumer before the first write. Other tests share this tap.
    expect((await apiRequest(request, 'GET', capture, { token })).status()).toBe(200)
    let ruleId: string | null = null
    let setId: string | null = null
    let memberId: string | null = null

    function record(response: APIResponse, commandId: string, resourceId: string) {
      expect(response.ok(), commandId).toBe(true)
      const operation = expectOperation(response, commandId)
      expect(operation.commandId).toBe(commandId)
      expect(operation.resourceId).toBe(resourceId)
      expected.push({ id: operation.logId, commandId, resourceId })
    }

    try {
      const rule = await apiRequest(request, 'POST', rules, { token, data: buildBusinessRulePayload(stamp) })
      ruleId = await createdId(rule)
      record(rule, 'business_rules.rule.create', ruleId)
      const detail = await apiRequest(request, 'GET', `${rules}/${ruleId}`, { token })
      const scope = await readJsonSafe<{ tenantId: string; organizationId: string }>(detail)
      const tenantId = expectId(scope?.tenantId, 'Expected rule tenant')
      const organizationId = expectId(scope?.organizationId, 'Expected rule organization')
      const ruleUpdate = await apiRequest(request, 'PUT', rules, { token, data: { id: ruleId, priority: 12 } })
      record(ruleUpdate, 'business_rules.rule.update', ruleId)

      const set = await apiRequest(request, 'POST', sets, {
        token, data: { setId: `QA_SET_${stamp}`, setName: 'QA command history' },
      })
      setId = await createdId(set)
      record(set, 'business_rules.rule_set.create', setId)
      const setUpdate = await apiRequest(request, 'PUT', sets, { token, data: { id: setId, enabled: false } })
      record(setUpdate, 'business_rules.rule_set.update', setId)

      const members = `${sets}/${setId}/members`
      const member = await apiRequest(request, 'POST', members, { token, data: { ruleId } })
      memberId = await createdId(member)
      record(member, 'business_rules.rule_set_member.add', memberId)
      const reordered = await apiRequest(request, 'PUT', members, { token, data: { memberId, sequence: 5 } })
      record(reordered, 'business_rules.rule_set_member.update', memberId)
      const removed = await apiRequest(request, 'DELETE', `${members}?memberId=${memberId}`, { token })
      record(removed, 'business_rules.rule_set_member.remove', memberId)
      memberId = null

      const setDelete = await apiRequest(request, 'DELETE', `${sets}?id=${setId}`, { token })
      record(setDelete, 'business_rules.rule_set.delete', setId)
      setId = null
      const ruleDelete = await apiRequest(request, 'DELETE', `${rules}?id=${ruleId}`, { token })
      record(ruleDelete, 'business_rules.rule.delete', ruleId)
      ruleId = null

      const ids = expected.map((entry) => entry.id)
      expect(new Set(ids).size).toBe(9)
      const actions: Record<string, string> = {
        create: 'created', update: 'updated', delete: 'deleted', add: 'created', remove: 'deleted',
      }
      const events = expected.map(({ commandId, resourceId }) => {
        const [moduleId, entity, action] = commandId.split('.')
        return { event: `${moduleId}.${entity}.${actions[action]}`, payload: { id: resourceId, tenantId, organizationId } }
      })
      const captured = await apiRequest(request, 'GET', capture, { token })
      const deliveries = await readJsonSafe<{ items: Event[] }>(captured)
      const resources = new Set(expected.map(({ resourceId }) => resourceId))
      expect(deliveries?.items.filter(({ payload }) => resources.has(payload.id))).toMatchObject(events)
      const logs = await apiRequest(request, 'GET', `/api/audit_logs/audit-logs/actions?ids=${ids.join(',')}`, { token })
      expect(logs.status()).toBe(200)
      const body = await readJsonSafe<{ items: AuditEntry[] }>(logs)
      const actual = body?.items.map(({ id, commandId, resourceId }) => ({ id, commandId, resourceId }))
      expect(actual).toEqual(expect.arrayContaining(expected))
    } finally {
      if (setId && memberId) {
        await deleteEntityByPathIfExists(request, token, `${sets}/${setId}/members?memberId=${memberId}`)
      }
      await deleteRuleSetIfExists(request, token, setId)
      await deleteBusinessRuleIfExists(request, token, ruleId)
    }
  })

  test('undo removes a created rule, restores edited fields and brings back a deleted rule', async ({ request }) => {
    skipIfUndoTestsDisabled()
    const token = await getAuthToken(request, 'admin')
    await runCrudUndoRoundTrip(request, token, {
      label: 'business_rules.rule',
      collectionPath: rules,
      readPath: (id) => `${rules}/${id}`,
      field: 'priority',
      createPayload: (stamp) => buildBusinessRulePayload(stamp),
      updatePayload: (id) => ({ id, priority: 9 }),
    })
  })

  test('the last-operation bar undoes a rule edit from the backend form', async ({ page }) => {
    skipIfUndoTestsDisabled()
    const token = await getAuthToken(page.request, 'admin')
    const payload = buildBusinessRulePayload(crypto.randomUUID())
    const ruleId = await createBusinessRuleFixture(page.request, token, payload)
    try {
      await login(page, 'admin')
      await page.goto(`/backend/rules/${ruleId}`)
      const name = page.locator('[data-crud-field-id="ruleName"] input').first()
      await expect(name).toHaveValue(payload.ruleName)
      await fillControlledInput(name, `${payload.ruleName} edited`)
      const save = page.waitForResponse(response =>
        response.request().method() === 'PUT' && new URL(response.url()).pathname === rules)
      await name.press('Control+Enter')
      expect((await save).status()).toBe(200)
      await expect(page).toHaveURL(url => url.pathname === '/backend/rules')

      const edited = await apiRequest(page.request, 'GET', `${rules}/${ruleId}`, { token })
      expect(await readJsonSafe(edited)).toMatchObject({ ruleName: `${payload.ruleName} edited` })
      const undoButton = page.getByRole('button', { name: /^Undo(?: last action)?$/ })
      await expect(undoButton).toBeVisible()
      const undo = page.waitForResponse(response =>
        response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/audit_logs/audit-logs/actions/undo')
      await undoButton.click()
      expect((await undo).status()).toBe(200)
      const restored = await apiRequest(page.request, 'GET', `${rules}/${ruleId}`, { token })
      expect(await readJsonSafe(restored)).toMatchObject({ id: ruleId, ruleName: payload.ruleName })
    } finally {
      await deleteBusinessRuleIfExists(page.request, token, ruleId)
    }
  })
})
