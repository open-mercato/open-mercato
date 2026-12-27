import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { deleteBusinessRuleIfExists } from '@open-mercato/core/helpers/integration/businessRulesFixtures'
import { fillControlledInput } from '@open-mercato/core/helpers/integration/ui'

const enDict = JSON.parse(readFileSync(new URL('../i18n/en.json', import.meta.url), 'utf8')) as Record<string, string>
const plDict = JSON.parse(readFileSync(new URL('../i18n/pl.json', import.meta.url), 'utf8')) as Record<string, string>

function interpolateRuleId(template: string, ruleId: string): string {
  return template.replace('{{ruleId}}', ruleId)
}

test.describe('TC-BR-7363: Duplicate and deleted Rule ID conflict handling', () => {
  for (const { locale, dict } of [
    { locale: 'en', dict: enDict },
    { locale: 'pl', dict: plDict },
  ] as const) {
    test(`shows field-level 409 conflicts on create, edit, and soft-deleted Rule ID reuse (${locale})`, async ({ page }) => {
      test.setTimeout(60_000)
      const token = await getAuthToken(page.request, 'admin')
      const suffix = randomUUID().replaceAll('-', '').slice(0, 12).toUpperCase()
      const ruleKeyA = `QA7363_A_${suffix}`
      const ruleKeyB = `QA7363_B_${suffix}`
      const expectedActiveConflict = interpolateRuleId(dict['business_rules.errors.duplicateRuleId'], ruleKeyA)
      const expectedDeletedConflict = interpolateRuleId(dict['business_rules.errors.duplicateDeletedRuleId'], ruleKeyA)

      let ruleAId: string | null = null
      let ruleBId: string | null = null

      try {
        // Seed two active business rules via API
        const createA = await apiRequest(page.request, 'POST', '/api/business_rules/rules', {
          token,
          data: {
            ruleId: ruleKeyA,
            ruleName: `QA 7363 Rule A ${suffix}`,
            ruleType: 'ACTION',
            entityType: 'Qa7363Entity',
            eventType: 'updated',
            conditionExpression: { field: 'status', operator: '=', value: 'ACTIVE' },
            successActions: [{ type: 'LOG', config: { level: 'info', message: 'a' } }],
          },
        })
        expect(createA.status()).toBe(201)
        ruleAId = expectId((await readJsonSafe<{ id?: string }>(createA))?.id, 'Rule A id')

        const createB = await apiRequest(page.request, 'POST', '/api/business_rules/rules', {
          token,
          data: {
            ruleId: ruleKeyB,
            ruleName: `QA 7363 Rule B ${suffix}`,
            ruleType: 'ACTION',
            entityType: 'Qa7363Entity',
            eventType: 'updated',
            conditionExpression: { field: 'status', operator: '=', value: 'ACTIVE' },
            successActions: [{ type: 'LOG', config: { level: 'info', message: 'b' } }],
          },
        })
        expect(createB.status()).toBe(201)
        ruleBId = expectId((await readJsonSafe<{ id?: string }>(createB))?.id, 'Rule B id')

        await login(page, 'admin')
        expect((await page.request.post('/api/auth/locale', { data: { locale } })).status()).toBe(200)

        // 1. Create page: duplicate of active Rule ID -> 409 + error rendered on ruleId field
        await page.goto('/backend/rules/create')
        const createRuleIdInput = page.locator('[data-crud-field-id="ruleId"] input')
        const createRuleNameInput = page.locator('[data-crud-field-id="ruleName"] input')
        const createEntityTypeInput = page.locator('[data-crud-field-id="entityType"]').getByRole('combobox')

        await expect(createRuleIdInput).toBeVisible()
        await fillControlledInput(createRuleNameInput, `QA 7363 Duplicate ${suffix}`)
        await page.locator('[data-crud-field-id="ruleType"] select').selectOption('ACTION')
        await fillControlledInput(createEntityTypeInput, 'Qa7363Entity')
        await createEntityTypeInput.press('Tab')
        await fillControlledInput(createRuleIdInput, ruleKeyA)

        const createConflictRespPromise = page.waitForResponse(
          (res) => new URL(res.url()).pathname === '/api/business_rules/rules' && res.request().method() === 'POST',
        )
        await page.locator('button[type="submit"]').first().click()
        const createConflictResp = await createConflictRespPromise
        expect(createConflictResp.status()).toBe(409)
        const createConflictBody = (await createConflictResp.json()) as {
          error?: string
          fieldErrors?: Record<string, string>
        }
        expect(createConflictBody?.error).toBe(expectedActiveConflict)
        expect(createConflictBody?.fieldErrors).toEqual({ ruleId: expectedActiveConflict })
        await expect(
          page.locator('[data-crud-field-id="ruleId"]').getByText(expectedActiveConflict, { exact: true }),
        ).toBeVisible()

        // 2. Edit page (PUT): renaming Rule B to active Rule A's Rule ID -> 409 (never 500) + field error on ruleId
        await page.goto(`/backend/rules/${ruleBId}`)
        const editRuleIdInput = page.locator('[data-crud-field-id="ruleId"] input')
        await expect(editRuleIdInput).toHaveValue(ruleKeyB)
        await fillControlledInput(editRuleIdInput, ruleKeyA)

        const editConflictRespPromise = page.waitForResponse(
          (res) => new URL(res.url()).pathname === '/api/business_rules/rules' && res.request().method() === 'PUT',
        )
        await page.locator('button[type="submit"]').first().click()
        const editConflictResp = await editConflictRespPromise
        expect(editConflictResp.status()).toBe(409)
        const editConflictBody = (await editConflictResp.json()) as {
          error?: string
          fieldErrors?: Record<string, string>
        }
        expect(editConflictBody?.error).toBe(expectedActiveConflict)
        expect(editConflictBody?.fieldErrors).toEqual({ ruleId: expectedActiveConflict })
        await expect(
          page.locator('[data-crud-field-id="ruleId"]').getByText(expectedActiveConflict, { exact: true }),
        ).toBeVisible()

        // 3. Soft-delete Rule A, then attempt to reuse its Rule ID on both Create and Edit
        const deleteAResp = await apiRequest(
          page.request,
          'DELETE',
          `/api/business_rules/rules?id=${encodeURIComponent(ruleAId)}`,
          { token },
        )
        expect(deleteAResp.status()).toBe(200)
        ruleAId = null

        // 3a. Create with deleted Rule ID -> 409 with distinct deleted-reserved message on ruleId field
        await page.goto('/backend/rules/create')
        const createDeletedRuleIdInput = page.locator('[data-crud-field-id="ruleId"] input')
        await expect(createDeletedRuleIdInput).toBeVisible()
        await fillControlledInput(page.locator('[data-crud-field-id="ruleName"] input'), `QA 7363 Deleted Reuse ${suffix}`)
        await page.locator('[data-crud-field-id="ruleType"] select').selectOption('ACTION')
        const entityTypeAfterDelete = page.locator('[data-crud-field-id="entityType"]').getByRole('combobox')
        await fillControlledInput(entityTypeAfterDelete, 'Qa7363Entity')
        await entityTypeAfterDelete.press('Tab')
        await fillControlledInput(createDeletedRuleIdInput, ruleKeyA)

        const createDeletedRespPromise = page.waitForResponse(
          (res) => new URL(res.url()).pathname === '/api/business_rules/rules' && res.request().method() === 'POST',
        )
        await page.locator('button[type="submit"]').first().click()
        const createDeletedResp = await createDeletedRespPromise
        expect(createDeletedResp.status()).toBe(409)
        const createDeletedBody = (await createDeletedResp.json()) as {
          error?: string
          fieldErrors?: Record<string, string>
        }
        expect(createDeletedBody?.error).toBe(expectedDeletedConflict)
        expect(createDeletedBody?.fieldErrors).toEqual({ ruleId: expectedDeletedConflict })
        await expect(
          page.locator('[data-crud-field-id="ruleId"]').getByText(expectedDeletedConflict, { exact: true }),
        ).toBeVisible()

        // 3b. Edit Rule B to deleted Rule A's Rule ID -> 409 (never 500) with distinct deleted-reserved message on ruleId field
        await page.goto(`/backend/rules/${ruleBId}`)
        const editAfterDeleteInput = page.locator('[data-crud-field-id="ruleId"] input')
        await expect(editAfterDeleteInput).toHaveValue(ruleKeyB)
        await fillControlledInput(editAfterDeleteInput, ruleKeyA)

        const editDeletedRespPromise = page.waitForResponse(
          (res) => new URL(res.url()).pathname === '/api/business_rules/rules' && res.request().method() === 'PUT',
        )
        await page.locator('button[type="submit"]').first().click()
        const editDeletedResp = await editDeletedRespPromise
        expect(editDeletedResp.status()).toBe(409)
        const editDeletedBody = (await editDeletedResp.json()) as {
          error?: string
          fieldErrors?: Record<string, string>
        }
        expect(editDeletedBody?.error).toBe(expectedDeletedConflict)
        expect(editDeletedBody?.fieldErrors).toEqual({ ruleId: expectedDeletedConflict })
        await expect(
          page.locator('[data-crud-field-id="ruleId"]').getByText(expectedDeletedConflict, { exact: true }),
        ).toBeVisible()
      } finally {
        await page.request.post('/api/auth/locale', { data: { locale: 'en' } }).catch(() => undefined)
        await deleteBusinessRuleIfExists(page.request, token, ruleAId)
        await deleteBusinessRuleIfExists(page.request, token, ruleBId)
      }
    })
  }
})
