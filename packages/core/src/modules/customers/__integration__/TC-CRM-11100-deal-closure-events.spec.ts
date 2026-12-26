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

export const integrationMeta = { dependsOnModules: ['customers', 'example'] }

type CapturedEvent = {
  event: string
  payload: Record<string, unknown>
}

async function listDealClosureEvents(
  request: APIRequestContext,
  token: string,
  dealId: string,
): Promise<string[]> {
  const response = await apiRequest(request, 'GET', '/api/example/qa-events?prefix=customers.deal.', { token })
  expect(response.status()).toBe(200)
  const payload = await readJsonSafe<{ items?: CapturedEvent[] }>(response)
  return (payload?.items ?? [])
    .filter(
      (item) =>
        item.payload?.id === dealId &&
        (item.event === 'customers.deal.won' || item.event === 'customers.deal.lost'),
    )
    .map((item) => item.event)
}

test.describe('CRM deal closure event deduplication (#11100) and guarded notes (#11204)', () => {
  test('emits deal closure events once on open->WON and skips alias-only win->won writes (#11100)', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const dealTitle = `QA Deal Closure ${randomUUID().slice(0, 8)}`
    let dealId: string | null = null

    try {
      dealId = await createDealFixture(request, token, { title: dealTitle, status: 'open' })
      expect(await listDealClosureEvents(request, token, dealId)).toEqual([])

      // 1. Case-variant open -> WON should close the deal and emit customers.deal.won once.
      const toWonRes = await apiRequest(request, 'PUT', '/api/customers/deals', {
        token,
        data: { id: dealId, status: 'WON' },
      })
      expect(toWonRes.status()).toBe(200)

      await expect
        .poll(() => listDealClosureEvents(request, token, dealId!), { timeout: 10_000, intervals: [250, 500] })
        .toEqual(['customers.deal.won'])

      // 2. Alias-only update win -> won must NOT emit a second customers.deal.won event.
      const aliasRes = await apiRequest(request, 'PUT', '/api/customers/deals', {
        token,
        data: { id: dealId, status: 'won' },
      })
      expect(aliasRes.status()).toBe(200)

      await new Promise((resolve) => setTimeout(resolve, 1000))
      expect(await listDealClosureEvents(request, token, dealId)).toEqual(['customers.deal.won'])

      // 3. Genuine outcome transition won -> lost should emit customers.deal.lost once.
      const toLostRes = await apiRequest(request, 'PUT', '/api/customers/deals', {
        token,
        data: { id: dealId, status: 'lost' },
      })
      expect(toLostRes.status()).toBe(200)

      await expect
        .poll(() => listDealClosureEvents(request, token, dealId!), { timeout: 10_000, intervals: [250, 500] })
        .toEqual(['customers.deal.won', 'customers.deal.lost'])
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
      const addNoteBtn = page.getByRole('button', { name: /write the first note|create a note|add a? ?note/i }).first()
      await addNoteBtn.click()
      const noteInput = page.locator('textarea').first()
      await noteInput.fill(personNoteText)
      const createResPromise = page.waitForResponse((res) =>
        new URL(res.url()).pathname === '/api/customers/comments' && res.request().method() === 'POST',
      )
      await page.locator('form button[type="submit"]').first().click()
      const createRes = await createResPromise
      expect(createRes.status()).toBeLessThan(300)
      await expect(page.getByText(personNoteText)).toBeVisible()

      // Company detail page: create and verify note
      await page.goto(`/backend/customers/companies/${companyId}?tab=notes`, { waitUntil: 'domcontentloaded' })
      await expect(page.getByText(`Guarded Company ${suffix}`).first()).toBeVisible()

      const companyNoteText = `Company guarded note ${suffix}`
      await page.getByRole('button', { name: /write the first note|create a note|add a? ?note/i }).first().click()
      await page.locator('textarea').first().fill(companyNoteText)
      const companyCreatePromise = page.waitForResponse((res) =>
        new URL(res.url()).pathname === '/api/customers/comments' && res.request().method() === 'POST',
      )
      await page.locator('form button[type="submit"]').first().click()
      const companyCreateRes = await companyCreatePromise
      expect(companyCreateRes.status()).toBeLessThan(300)
      await expect(page.getByText(companyNoteText)).toBeVisible()

      // Confirm comments API enforces optimistic-lock header on PUT
      const listRes = await apiRequest(request, 'GET', `/api/customers/comments?entityId=${encodeURIComponent(companyId)}`, { token })
      expect(listRes.status()).toBe(200)
      const commentsPayload = await readJsonSafe<{ items?: Array<{ id: string; updated_at?: string; updatedAt?: string }> }>(listRes)
      const savedComment = commentsPayload?.items?.[0]
      const updatedAt = savedComment?.updated_at ?? savedComment?.updatedAt
      expect(savedComment?.id).toBeTruthy()
      expect(updatedAt).toBeTruthy()

      const staleRes = await apiRequest(request, 'PUT', '/api/customers/comments', {
        token,
        headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: '2020-01-01T00:00:00.000Z' },
        data: { id: savedComment!.id, body: `${companyNoteText} stale` },
      })
      expect(staleRes.status()).toBe(409)

      const updateRes = await apiRequest(request, 'PUT', '/api/customers/comments', {
        token,
        headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: updatedAt! },
        data: { id: savedComment!.id, body: `${companyNoteText} updated` },
      })
      expect(updateRes.status()).toBe(200)
    } finally {
      await deleteEntityIfExists(request, token, '/api/customers/people', personId)
      await deleteEntityIfExists(request, token, '/api/customers/companies', companyId)
    }
  })
})
