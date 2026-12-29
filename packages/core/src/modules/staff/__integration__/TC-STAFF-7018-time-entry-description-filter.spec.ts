import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createTestCustomer, type TestCustomerFixture } from './fixtures'

/**
 * TC-STAFF-7018: Time tracking entries "Description contains" filter (#7018).
 *
 * Verifies that plaintext `staff:staff_time_entry.notes` queries match exact substrings:
 * - short words are not silently dropped (`QA meeting`, `Bug UX triage meeting` -> 0 matches)
 * - infix substrings (`riage`) and prefixes (`tria`) match `Bug triage meeting`
 * - both the API and the `/backend/staff/time-tracking/entries` UI reflect the same results.
 */

const ENTRIES_PATH = '/api/staff/timesheets/time-entries'
const PROJECTS_PATH = '/api/staff/timesheets/time-projects'
const SELF_MEMBER_PATH = '/api/staff/team-members/self'
const ENTRIES_PAGE = '/backend/staff/time-tracking/entries'

type ListBody = { items?: Array<{ id?: string; notes?: string }>; total?: number }

async function ensureSelfStaffMemberId(
  request: APIRequestContext,
  token: string,
  displayName: string,
): Promise<{ id: string; created: boolean }> {
  const read = async (): Promise<string | null> => {
    const response = await apiRequest(request, 'GET', SELF_MEMBER_PATH, { token })
    if (!response.ok()) return null
    const body = await readJsonSafe<{ member?: { id?: string } | null }>(response)
    const id = body?.member?.id
    return typeof id === 'string' && id.length > 0 ? id : null
  }
  const existing = await read()
  if (existing) return { id: existing, created: false }
  const response = await apiRequest(request, 'POST', SELF_MEMBER_PATH, { token, data: { displayName } })
  expect(response.ok(), `POST ${SELF_MEMBER_PATH} should create staff profile: ${response.status()}`).toBeTruthy()
  const created = await read()
  expect(created, 'staff profile should be readable after creation').toBeTruthy()
  return { id: created as string, created: true }
}

async function queryEntries(request: APIRequestContext, token: string, projectId: string, q: string): Promise<ListBody> {
  const params = new URLSearchParams({ projectId, q, pageSize: '50' })
  const response = await apiRequest(request, 'GET', `${ENTRIES_PATH}?${params.toString()}`, { token })
  expect(response.status(), `GET ${ENTRIES_PATH}?${params.toString()}`).toBe(200)
  return ((await readJsonSafe<ListBody>(response)) ?? {}) as ListBody
}

test.describe('TC-STAFF-7018: time-entries description contains filter', () => {
  test('respects short words and infix substrings in API and entries list UI', async ({ page, context, request, baseURL }) => {
    const stamp = `${String(Date.now()).slice(-6)}-${randomUUID().replace(/-/g, '').slice(0, 6)}`
    const token = await getAuthToken(request, 'admin')
    const entryDate = new Date().toISOString().slice(0, 10)
    const sprintNotes = `Sprint planning meeting ${stamp}`
    const triageNotes = `Bug triage meeting ${stamp}`

    let customer: TestCustomerFixture | null = null
    let projectId: string | null = null
    let selfMember: { id: string; created: boolean } | null = null
    const entryIds: string[] = []
    let origin: string | null = null

    try {
      selfMember = await ensureSelfStaffMemberId(request, token, `QA7018 Member ${stamp}`)
      customer = await createTestCustomer(request, token, { displayName: `QA7018 Customer ${stamp}` })

      const projectResponse = await apiRequest(request, 'POST', PROJECTS_PATH, {
        token,
        data: {
          name: `QA7018 Project ${stamp}`,
          code: `Q7018-${stamp}`,
          customerId: customer.id,
          status: 'active',
          currencyCode: 'EUR',
          billableByDefault: true,
        },
      })
      expect(projectResponse.status(), await projectResponse.text()).toBe(201)
      projectId = (await readJsonSafe<{ id?: string }>(projectResponse))?.id ?? null
      expect(projectId).toBeTruthy()

      const assignResponse = await apiRequest(request, 'POST', `${PROJECTS_PATH}/${projectId}/employees`, {
        token,
        data: { staffMemberId: selfMember.id, status: 'active', assignedStartDate: entryDate },
      })
      expect(assignResponse.ok(), await assignResponse.text()).toBeTruthy()

      for (const notes of [sprintNotes, triageNotes]) {
        const entryResponse = await apiRequest(request, 'POST', ENTRIES_PATH, {
          token,
          data: {
            staffMemberId: selfMember.id,
            timeProjectId: projectId,
            date: entryDate,
            durationMinutes: 60,
            source: 'manual',
            isBillable: true,
            notes,
          },
        })
        expect(entryResponse.status(), await entryResponse.text()).toBe(201)
        const id = (await readJsonSafe<{ id?: string }>(entryResponse))?.id
        expect(id).toBeTruthy()
        entryIds.push(id as string)
      }

      // API assertions: short words must not be dropped; infix and prefix must match.
      const qaMeeting = await queryEntries(request, token, projectId!, 'QA meeting')
      expect(qaMeeting.items ?? [], 'short word "QA" must not be ignored').toHaveLength(0)

      const bugUxTriage = await queryEntries(request, token, projectId!, 'Bug UX triage meeting')
      expect(bugUxTriage.items ?? [], 'short word "UX" must not be ignored').toHaveLength(0)

      const infixMatch = await queryEntries(request, token, projectId!, 'riage')
      expect((infixMatch.items ?? []).map((item) => item.notes)).toEqual([triageNotes])

      const prefixMatch = await queryEntries(request, token, projectId!, 'tria')
      expect((prefixMatch.items ?? []).map((item) => item.notes)).toEqual([triageNotes])

      // UI verification: mirror the exact user flow from #7018 on `/backend/staff/time-tracking/entries`.
      await login(page, 'admin')
      origin = baseURL ?? new URL(page.url()).origin
      await page.goto(`${ENTRIES_PAGE}?ids=${entryIds.join(',')}`, { waitUntil: 'domcontentloaded' })
      await expect(page.getByText(triageNotes)).toBeVisible({ timeout: 15_000 })
      await expect(page.getByText(sprintNotes)).toBeVisible()

      const applyDescriptionFilter = async (
        phrase: string,
        labels: { filters: RegExp; description: RegExp; apply: RegExp } = {
          filters: /^Filters/i,
          description: /Description contains/i,
          apply: /^Apply$/i,
        },
      ) => {
        await page.getByRole('button', { name: labels.filters }).click()
        const input = page.getByRole('textbox', { name: labels.description })
        await expect(input).toBeVisible({ timeout: 10_000 })
        await input.fill(phrase)
        const responsePromise = page.waitForResponse((response) => {
          if (response.request().method() !== 'GET' || !response.ok()) return false
          const url = new URL(response.url())
          return url.pathname === ENTRIES_PATH && url.searchParams.get('q') === phrase
        })
        await page.getByRole('button', { name: labels.apply }).last().click()
        await responsePromise
      }

      // Bare infix substring "riage" finds only "Bug triage meeting".
      await applyDescriptionFilter('riage')
      await expect(page.getByText(triageNotes)).toBeVisible({ timeout: 10_000 })
      await expect(page.getByText(sprintNotes)).toHaveCount(0)

      // Prefix substring "tria" also finds only "Bug triage meeting".
      await applyDescriptionFilter('tria')
      await expect(page.getByText(triageNotes)).toBeVisible({ timeout: 10_000 })
      await expect(page.getByText(sprintNotes)).toHaveCount(0)

      // Short words "QA" and "UX" are not ignored.
      await applyDescriptionFilter('Bug UX triage meeting')
      await expect(page.getByText(triageNotes)).toHaveCount(0, { timeout: 10_000 })
      await expect(page.getByText(sprintNotes)).toHaveCount(0)

      // Polish UI check ("Opis zawiera") with short-word phrase "QA meeting" and infix "riage".
      const plLabels = { filters: /^Filtry/i, description: /Opis zawiera/i, apply: /^Zastosuj$/i }
      await context.addCookies([{ name: 'locale', value: 'pl', url: origin }])
      await page.goto(`${ENTRIES_PAGE}?ids=${entryIds.join(',')}`, { waitUntil: 'domcontentloaded' })
      await expect(page.getByText(triageNotes)).toBeVisible({ timeout: 15_000 })
      await applyDescriptionFilter('QA meeting', plLabels)
      await expect(page.getByText(triageNotes)).toHaveCount(0, { timeout: 10_000 })
      await expect(page.getByText(sprintNotes)).toHaveCount(0)
      await applyDescriptionFilter('riage', plLabels)
      await expect(page.getByText(triageNotes)).toBeVisible({ timeout: 10_000 })
      await expect(page.getByText(sprintNotes)).toHaveCount(0)
    } finally {
      if (origin) {
        await context.addCookies([{ name: 'locale', value: 'en', url: origin }]).catch(() => {})
      }
      for (const entryId of entryIds) {
        await apiRequest(request, 'DELETE', `${ENTRIES_PATH}?id=${encodeURIComponent(entryId)}`, { token }).catch(() => {})
      }
      if (projectId) {
        await apiRequest(request, 'DELETE', `${PROJECTS_PATH}?id=${encodeURIComponent(projectId)}`, { token }).catch(() => {})
      }
      if (customer) await customer.cleanup()
      if (selfMember?.created) {
        await apiRequest(request, 'DELETE', `/api/staff/team-members?id=${encodeURIComponent(selfMember.id)}`, { token }).catch(() => {})
      }
    }
  })
})
