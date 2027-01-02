import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext, type Page } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { createCompanyFixture, deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = {
  dependsOnModules: ['eudr', 'customers'],
}

const SUBMISSIONS_PATH = '/api/eudr/evidence-submissions'
const STATEMENTS_PATH = '/api/eudr/statements'
const COMPANIES_PATH = '/api/customers/companies'
const MAX_QUANTITY_ERROR = 'Quantity must not exceed 99,999,999,999.999.'
const OVER_LIMIT_VALUES = [99_999_999_999.9995, 100_000_000_000, 999_999_999_999, 1_000_000_000_000] as const

type ValidationErrorBody = {
  error?: string
  code?: string
  details?: Array<{
    path?: Array<string | number>
    message?: string
  }>
}

type SubmissionItem = {
  id: string
  quantityKg?: string | number | null
  updatedAt?: string | null
}

type StatementItem = {
  id: string
  title?: string | null
  quantityKg?: string | number | null
  supplementaryQuantity?: string | number | null
  updatedAt?: string | null
}

async function readSubmission(request: APIRequestContext, token: string, id: string): Promise<SubmissionItem | null> {
  const response = await apiRequest(request, 'GET', `${SUBMISSIONS_PATH}?id=${encodeURIComponent(id)}`, { token })
  expect(response.status()).toBe(200)
  const body = await readJsonSafe<{ items?: SubmissionItem[] }>(response)
  return body?.items?.[0] ?? null
}

async function readStatement(request: APIRequestContext, token: string, id: string): Promise<StatementItem | null> {
  const response = await apiRequest(request, 'GET', `${STATEMENTS_PATH}?id=${encodeURIComponent(id)}`, { token })
  expect(response.status()).toBe(200)
  const body = await readJsonSafe<{ items?: StatementItem[] }>(response)
  return body?.items?.[0] ?? null
}

async function selectCommodity(page: Page, label: string): Promise<void> {
  const field = page.locator('[data-crud-field-id="commodity"]').first()
  const combobox = field.locator('[role="combobox"]').first()
  if (await combobox.count()) {
    await expect(combobox).toBeEnabled({ timeout: 15_000 })
    await combobox.click()
    await page.getByRole('option', { name: label, exact: true }).first().click()
    return
  }
  await field.locator('select').first().selectOption({ label })
}

test.describe('TC-EUDR-15055: EUDR numeric(14,3) quantity upper-bound validation', () => {
  test('rejects >= 10^11 quantities with HTTP 400 and accepts max numeric(14,3) via evidence-submissions API', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const stamp = randomUUID()
    const supplierId = await createCompanyFixture(request, token, `TC-EUDR-15055 Supplier ${stamp}`)
    let submissionId: string | null = null

    try {
      for (const overLimit of OVER_LIMIT_VALUES) {
        const rejectedCreate = await apiRequest(request, 'POST', SUBMISSIONS_PATH, {
          token,
          data: {
            supplierEntityId: supplierId,
            commodity: 'coffee',
            quantityKg: overLimit,
          },
        })
        expect(rejectedCreate.status(), `POST quantityKg=${overLimit} should return 400`).toBe(400)
        const body = await readJsonSafe<ValidationErrorBody>(rejectedCreate)
        expect(body?.code).not.toBe('DATABASE_ERROR')
        const issue = body?.details?.find((entry) => entry.path?.join('.') === 'quantityKg')
        expect(issue?.message).toBe(MAX_QUANTITY_ERROR)
      }

      const created = await apiRequest(request, 'POST', SUBMISSIONS_PATH, {
        token,
        data: {
          supplierEntityId: supplierId,
          commodity: 'coffee',
          quantityKg: 99_999_999_999,
        },
      })
      expect(created.status()).toBe(201)
      submissionId = expectId((await readJsonSafe<{ id?: string }>(created))?.id, 'created submission')
      const createdRow = await readSubmission(request, token, submissionId)
      expect(Number(createdRow?.quantityKg)).toBe(99_999_999_999)

      const updatedMax = await apiRequest(request, 'PUT', SUBMISSIONS_PATH, {
        token,
        data: {
          id: submissionId,
          quantityKg: 99_999_999_999.999,
        },
      })
      expect(updatedMax.status()).toBe(200)
      const updatedRow = await readSubmission(request, token, submissionId)
      expect(String(updatedRow?.quantityKg)).toBe('99999999999.999')

      for (const overLimit of [999_999_999_999, 1_000_000_000_000]) {
        const rejectedUpdate = await apiRequest(request, 'PUT', SUBMISSIONS_PATH, {
          token,
          data: {
            id: submissionId,
            quantityKg: overLimit,
          },
        })
        expect(rejectedUpdate.status(), `PUT quantityKg=${overLimit} should return 400`).toBe(400)
        const body = await readJsonSafe<ValidationErrorBody>(rejectedUpdate)
        expect(body?.code).not.toBe('DATABASE_ERROR')
        const issue = body?.details?.find((entry) => entry.path?.join('.') === 'quantityKg')
        expect(issue?.message).toBe(MAX_QUANTITY_ERROR)
      }

      const afterRejectedUpdate = await readSubmission(request, token, submissionId)
      expect(String(afterRejectedUpdate?.quantityKg)).toBe('99999999999.999')
    } finally {
      await deleteEntityIfExists(request, token, SUBMISSIONS_PATH, submissionId)
      await deleteEntityIfExists(request, token, COMPANIES_PATH, supplierId)
    }
  })

  test('rejects >= 10^11 quantityKg and supplementaryQuantity with HTTP 400 and accepts max numeric(14,3) via statements API', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const stamp = randomUUID()
    let statementId: string | null = null

    try {
      for (const field of ['quantityKg', 'supplementaryQuantity'] as const) {
        for (const overLimit of OVER_LIMIT_VALUES) {
          const rejectedCreate = await apiRequest(request, 'POST', STATEMENTS_PATH, {
            token,
            data: {
              title: `TC-EUDR-15055 ${stamp}`,
              commodity: 'coffee',
              [field]: overLimit,
            },
          })
          expect(rejectedCreate.status(), `POST ${field}=${overLimit} should return 400`).toBe(400)
          const body = await readJsonSafe<ValidationErrorBody>(rejectedCreate)
          expect(body?.code).not.toBe('DATABASE_ERROR')
          const issue = body?.details?.find((entry) => entry.path?.join('.') === field)
          expect(issue?.message).toBe(MAX_QUANTITY_ERROR)
        }
      }

      const created = await apiRequest(request, 'POST', STATEMENTS_PATH, {
        token,
        data: {
          title: `TC-EUDR-15055 ${stamp}`,
          commodity: 'coffee',
          quantityKg: 99_999_999_999,
          supplementaryUnit: 'L',
          supplementaryQuantity: 99_999_999_999.999,
        },
      })
      expect(created.status()).toBe(201)
      statementId = expectId((await readJsonSafe<{ id?: string }>(created))?.id, 'created statement')
      const createdRow = await readStatement(request, token, statementId)
      expect(Number(createdRow?.quantityKg)).toBe(99_999_999_999)
      expect(String(createdRow?.supplementaryQuantity)).toBe('99999999999.999')

      const updatedMax = await apiRequest(request, 'PUT', STATEMENTS_PATH, {
        token,
        data: {
          id: statementId,
          quantityKg: 99_999_999_999.999,
          supplementaryQuantity: 99_999_999_999,
        },
      })
      expect(updatedMax.status()).toBe(200)
      const updatedRow = await readStatement(request, token, statementId)
      expect(String(updatedRow?.quantityKg)).toBe('99999999999.999')
      expect(Number(updatedRow?.supplementaryQuantity)).toBe(99_999_999_999)

      for (const field of ['quantityKg', 'supplementaryQuantity'] as const) {
        const rejectedUpdate = await apiRequest(request, 'PUT', STATEMENTS_PATH, {
          token,
          data: {
            id: statementId,
            [field]: 1_000_000_000_000,
          },
        })
        expect(rejectedUpdate.status(), `PUT ${field}=1000000000000 should return 400`).toBe(400)
        const body = await readJsonSafe<ValidationErrorBody>(rejectedUpdate)
        expect(body?.code).not.toBe('DATABASE_ERROR')
        const issue = body?.details?.find((entry) => entry.path?.join('.') === field)
        expect(issue?.message).toBe(MAX_QUANTITY_ERROR)
      }
    } finally {
      await deleteEntityIfExists(request, token, STATEMENTS_PATH, statementId)
    }
  })

  test('shows field validation errors for >= 10^11 and saves valid max on evidence submission create and edit UI', async ({ page, request }) => {
    const token = await getAuthToken(request, 'admin')
    const stamp = randomUUID()
    const supplierName = `TC-EUDR-15055 UI Supplier ${stamp}`
    const supplierId = await createCompanyFixture(request, token, supplierName)
    let submissionId: string | null = null

    try {
      await login(page, 'admin')
      await page.goto('/backend/eudr/evidence-submissions/create', { waitUntil: 'domcontentloaded' })

      await page.getByRole('combobox', { name: /Supplier/ }).fill(supplierName)
      await page.getByRole('option').filter({ hasText: supplierName }).first().click()
      await selectCommodity(page, 'Coffee')

      const quantityField = page.locator('[data-crud-field-id="quantityKg"]').first()
      const quantityInput = quantityField.locator('input').first()
      await quantityInput.fill('999999999999')
      await page.getByRole('button', { name: 'Create submission', exact: true }).first().click()

      await expect(quantityField.getByText(MAX_QUANTITY_ERROR)).toBeVisible({ timeout: 10_000 })
      await expect(page.getByText('Internal server error')).not.toBeVisible()
      await expect(page).toHaveURL(/\/backend\/eudr\/evidence-submissions\/create$/)

      await quantityInput.fill('99999999999')
      await page.getByRole('button', { name: 'Create submission', exact: true }).first().click()
      await page.waitForURL(
        (url) => /\/backend\/eudr\/evidence-submissions\/[0-9a-f-]{36}$/i.test(url.pathname),
        { timeout: 30_000 },
      )
      submissionId = page.url().split('/').pop() ?? null
      expect(submissionId).toBeTruthy()

      const editQuantityField = page.locator('[data-crud-field-id="quantityKg"]').first()
      const editQuantityInput = editQuantityField.locator('input').first()
      await expect(editQuantityInput).toHaveValue('99999999999', { timeout: 15_000 })

      await editQuantityInput.fill('1000000000000')
      await page.getByRole('button', { name: 'Save submission', exact: true }).first().click()
      await expect(editQuantityField.getByText(MAX_QUANTITY_ERROR)).toBeVisible({ timeout: 10_000 })
      await expect(page.getByText('Internal server error')).not.toBeVisible()

      await editQuantityInput.fill('99999999999.999')
      await page.getByRole('button', { name: 'Save submission', exact: true }).first().click()
      await page.waitForURL(
        (url) => url.pathname.endsWith('/backend/eudr/evidence-submissions'),
        { timeout: 30_000 },
      )

      const persisted = await readSubmission(request, token, submissionId!)
      expect(String(persisted?.quantityKg)).toBe('99999999999.999')
    } finally {
      await deleteEntityIfExists(request, token, SUBMISSIONS_PATH, submissionId)
      await deleteEntityIfExists(request, token, COMPANIES_PATH, supplierId)
    }
  })

  test('shows field validation errors for >= 10^11 and saves valid max on statement create and edit UI', async ({ page, request }) => {
    const token = await getAuthToken(request, 'admin')
    const stamp = randomUUID()
    const title = `TC-EUDR-15055 UI Statement ${stamp}`
    let statementId: string | null = null

    try {
      await login(page, 'admin')
      await page.goto('/backend/eudr/statements/create', { waitUntil: 'domcontentloaded' })

      await page.locator('[data-crud-field-id="title"] input').first().fill(title)
      await selectCommodity(page, 'Coffee')

      const quantityField = page.locator('[data-crud-field-id="quantityKg"]').first()
      const supplementaryField = page.locator('[data-crud-field-id="supplementaryQuantity"]').first()
      await quantityField.locator('input').first().fill('999999999999')
      await page.getByRole('button', { name: 'Create statement', exact: true }).first().click()

      await expect(quantityField.getByText(MAX_QUANTITY_ERROR)).toBeVisible({ timeout: 10_000 })
      await expect(page.getByText('Internal server error')).not.toBeVisible()

      await quantityField.locator('input').first().fill('99999999999')
      await supplementaryField.locator('input').first().fill('1000000000000')
      await page.getByRole('button', { name: 'Create statement', exact: true }).first().click()

      await expect(supplementaryField.getByText(MAX_QUANTITY_ERROR)).toBeVisible({ timeout: 10_000 })
      await expect(page.getByText('Internal server error')).not.toBeVisible()

      await supplementaryField.locator('input').first().fill('99999999999.999')
      await page.getByRole('button', { name: 'Create statement', exact: true }).first().click()
      await page.waitForURL(
        (url) => url.pathname.endsWith('/backend/eudr/statements'),
        { timeout: 30_000 },
      )

      const listResponse = await apiRequest(
        request,
        'GET',
        `${STATEMENTS_PATH}?search=${encodeURIComponent(stamp)}`,
        { token },
      )
      expect(listResponse.status()).toBe(200)
      const listBody = await readJsonSafe<{ items?: StatementItem[] }>(listResponse)
      statementId = listBody?.items?.find((item) => item.title === title)?.id ?? null
      expect(statementId).toBeTruthy()

      await page.goto(`/backend/eudr/statements/${statementId}`, { waitUntil: 'domcontentloaded' })
      const editQuantityField = page.locator('[data-crud-field-id="quantityKg"]').first()
      const editQuantityInput = editQuantityField.locator('input').first()
      await expect(editQuantityInput).toHaveValue('99999999999', { timeout: 15_000 })

      await editQuantityInput.fill('1000000000000')
      await page.getByRole('button', { name: 'Save statement', exact: true }).first().click()
      await expect(editQuantityField.getByText(MAX_QUANTITY_ERROR)).toBeVisible({ timeout: 10_000 })
      await expect(page.getByText('Internal server error')).not.toBeVisible()

      await editQuantityInput.fill('99999999999.999')
      await page.getByRole('button', { name: 'Save statement', exact: true }).first().click()
      await page.waitForURL(
        (url) => url.pathname.endsWith('/backend/eudr/statements'),
        { timeout: 30_000 },
      )

      const persisted = await readStatement(request, token, statementId!)
      expect(String(persisted?.quantityKg)).toBe('99999999999.999')
      expect(String(persisted?.supplementaryQuantity)).toBe('99999999999.999')
    } finally {
      await deleteEntityIfExists(request, token, STATEMENTS_PATH, statementId)
    }
  })
})
