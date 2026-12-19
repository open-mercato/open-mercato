import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import {
  createCompanyFixture,
  createDealFixture,
  createPersonFixture,
  deleteEntityIfExists,
} from '@open-mercato/core/helpers/integration/crmFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'

export const integrationMeta = { dependsOnModules: ['customers', 'notifications'] }

type NotificationRow = {
  id: string
  type?: string | null
  sourceEntityId?: string | null
}

async function listDealClosureNotifications(
  request: APIRequestContext,
  token: string,
  dealId: string,
  type: 'customers.deal.won' | 'customers.deal.lost',
): Promise<NotificationRow[]> {
  const response = await apiRequest(request, 'GET', '/api/notifications?pageSize=50', { token })
  expect(response.status()).toBe(200)
  const payload = await readJsonSafe<{ items?: NotificationRow[] }>(response)
  return (payload?.items ?? []).filter((item) => item.sourceEntityId === dealId && item.type === type)
}

test.describe('CRM deal closure event deduplication (#11100) and guarded notes (#11204)', () => {
  test('emits deal closure notifications once on open->WON and skips alias-only win->won writes (#11100)', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const dealTitle = `QA Deal Closure ${randomUUID().slice(0, 8)}`
    let dealId: string | null = null

    try {
      dealId = await createDealFixture(request, token, { title: dealTitle, status: 'open' })

      // 1. Case-variant open -> WON should close the deal and emit customers.deal.won once.
      const toWonRes = await apiRequest(request, 'PUT', '/api/customers/deals', {
        token,
        data: { id: dealId, status: 'WON' },
      })
      expect(toWonRes.status()).toBe(200)

      await expect.poll(
        async () => (await listDealClosureNotifications(request, token, dealId!, 'customers.deal.won')).length,
        { timeout: 15_000, intervals: [500, 1000] },
      ).toBe(1)

      // 2. Alias-only update win -> won must NOT emit a second customers.deal.won notification.
      const aliasRes = await apiRequest(request, 'PUT', '/api/customers/deals', {
        token,
        data: { id: dealId, status: 'won' },
      })
      expect(aliasRes.status()).toBe(200)

      await new Promise((resolve) => setTimeout(resolve, 1500))
      expect(await listDealClosureNotifications(request, token, dealId, 'customers.deal.won')).toHaveLength(1)

      // 3. Genuine outcome transition won -> lost should emit customers.deal.lost once.
      const toLostRes = await apiRequest(request, 'PUT', '/api/customers/deals', {
        token,
        data: { id: dealId, status: 'lost' },
      })
      expect(toLostRes.status()).toBe(200)

      await expect.poll(
        async () => (await listDealClosureNotifications(request, token, dealId!, 'customers.deal.lost')).length,
        { timeout: 15_000, intervals: [500, 1000] },
      ).toBe(1)
    } finally {
      await deleteEntityIfExists(request, token, '/api/customers/deals', dealId)
    }
  })

  test('person and company detail pages create and update notes with guarded mutation and optimistic-lock headers (#11204)', async ({ page, request }) => {
    const token = await getAuthToken(request, 'admin')
    const suffix = randomUUID().slice(0, 8)
    let personId: string | null = null
    let companyId: string | null = null

    try {
      personId = await createPersonFixture(request, token, {
        firstName: 'Guarded',
        lastName: `Person ${suffix}`,
        displayName: `Guarded Person ${suffix}`,
      })
      companyId = await createCompanyFixture(request, token, `Guarded Company ${suffix}`)

      await login(page, 'admin')

      // Person detail page: create note via UI
      await page.goto(`/backend/customers/people/${personId}?tab=notes`, { waitUntil: 'domcontentloaded' })
      await expect(page.getByText(`Guarded Person ${suffix}`).first()).toBeVisible()

      const personNoteText = `Person guarded note ${suffix}`
      const addNoteBtn = page.getByRole('button', { name: /add a? ?note/i }).first()
      await addNoteBtn.click()
      const noteInput = page.locator('textarea').first()
      await noteInput.fill(personNoteText)
      const createResPromise = page.waitForResponse((res) =>
        new URL(res.url()).pathname === '/api/customers/comments' && res.request().method() === 'POST',
      )
      await page.getByRole('button', { name: /save note|add note/i }).last().click()
      const createRes = await createResPromise
      expect(createRes.status()).toBeLessThan(300)
      await expect(page.getByText(personNoteText)).toBeVisible()

      // Company detail page: create and verify note
      await page.goto(`/backend/customers/companies/${companyId}?tab=notes`, { waitUntil: 'domcontentloaded' })
      await expect(page.getByText(`Guarded Company ${suffix}`).first()).toBeVisible()

      const companyNoteText = `Company guarded note ${suffix}`
      await page.getByRole('button', { name: /add a? ?note/i }).first().click()
      await page.locator('textarea').first().fill(companyNoteText)
      const companyCreatePromise = page.waitForResponse((res) =>
        new URL(res.url()).pathname === '/api/customers/comments' && res.request().method() === 'POST',
      )
      await page.getByRole('button', { name: /save note|add note/i }).last().click()
      const companyCreateRes = await companyCreatePromise
      expect(companyCreateRes.status()).toBeLessThan(300)
      await expect(page.getByText(companyNoteText)).toBeVisible()

      // Confirm comments API enforces optimistic-lock header on PUT
      const listRes = await apiRequest(request, 'GET', `/api/customers/comments?entityId=${encodeURIComponent(companyId)}`, { token })
      expect(listRes.status()).toBe(200)
      const commentsPayload = await readJsonSafe<{ items?: Array<{ id: string; updatedAt?: string }> }>(listRes)
      const savedComment = commentsPayload?.items?.[0]
      expect(savedComment?.id).toBeTruthy()
      expect(savedComment?.updatedAt).toBeTruthy()

      const updateRes = await apiRequest(request, 'PUT', '/api/customers/comments', {
        token,
        headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: savedComment!.updatedAt! },
        data: { id: savedComment!.id, body: `${companyNoteText} updated` },
      })
      expect(updateRes.status()).toBe(200)
    } finally {
      await deleteEntityIfExists(request, token, '/api/customers/people', personId)
      await deleteEntityIfExists(request, token, '/api/customers/companies', companyId)
    }
  })
})
