import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { acknowledgeGlobalNotices } from '@open-mercato/core/helpers/integration/auth'
import {
  createCompanyFixture,
  createPersonFixture,
  deleteEntityIfExists,
} from '@open-mercato/core/helpers/integration/crmFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createInteractionFixture } from '@open-mercato/core/helpers/integration/interactionFixtures'
import { createMinimalRoleUser, type ScopedActor } from '@open-mercato/core/helpers/integration/scopedActorFixtures'

export const integrationMeta = {
  dependsOnModules: ['dashboards'],
}

type EnrichedCompanyRow = {
  companyId: string
  displayName: string
  lastContactAt: string | null
}

const MEETING_AT = '2025-03-01T10:00:00.000Z'
const PRIVATE_EMAIL_AT = '2025-03-03T10:00:00.000Z'

/**
 * TC-CRM-13962: Security regression test for #13962.
 *
 * Verifies:
 * 1. GET /api/customers/people/[id]/email-threads requires BOTH customers.people.view
 *    and customers.interactions.view (403 without interactions.view, 200 with both).
 * 2. GET /api/customers/people/[id]/companies/enriched withholds lastContactAt (null)
 *    without customers.interactions.view, and when interactions.view IS granted it
 *    ignores colleagues' private emails (strict owner-only, including for superadmin)
 *    while still showing completed visible interactions (e.g. meetings).
 * 3. On the Person v2 detail UI, a people-only viewer never triggers a 403 call to
 *    /email-threads and a people+companies viewer (without interactions.view) sees
 *    no last-contact timestamp on the linked company card.
 */
test.describe('TC-CRM-13962: email-threads and enriched company recency ACL', () => {
  test('enforces customers.interactions.view and private-email visibility across API and UI', async ({ page, request }, testInfo) => {
    test.slow()

    const adminToken = await getAuthToken(request, 'admin')
    const superadminToken = await getAuthToken(request, 'superadmin')
    const marker = randomUUID()
    let owner: ScopedActor | undefined
    let coworker: ScopedActor | undefined
    let peopleOnly: ScopedActor | undefined
    let peopleCompaniesOnly: ScopedActor | undefined
    let companyId: string | null = null
    let personId: string | null = null
    const interactionIds: string[] = []

    try {
      owner = await createMinimalRoleUser(request, {
        label: 'crm-13962-owner',
        features: [
          'customers.people.view',
          'customers.companies.view',
          'customers.interactions.view',
          'customers.interactions.manage',
        ],
      })
      coworker = await createMinimalRoleUser(request, {
        label: 'crm-13962-coworker',
        features: [
          'customers.people.view',
          'customers.companies.view',
          'customers.interactions.view',
        ],
      })
      peopleOnly = await createMinimalRoleUser(request, {
        label: 'crm-13962-people-only',
        features: ['customers.people.view', 'dashboards.view'],
      })
      peopleCompaniesOnly = await createMinimalRoleUser(request, {
        label: 'crm-13962-people-companies',
        features: ['customers.people.view', 'customers.companies.view', 'dashboards.view'],
      })

      const companyName = `Recency Co ${marker}`
      const personName = `Recency Person ${marker}`
      companyId = await createCompanyFixture(request, adminToken, companyName)
      personId = await createPersonFixture(request, adminToken, {
        firstName: 'Recency',
        lastName: marker,
        displayName: personName,
        companyEntityId: companyId,
      })

      // 1. Control: /api/customers/interactions returns 403 without customers.interactions.view.
      const interactionsControl = await apiRequest(
        request,
        'GET',
        `/api/customers/interactions?entityId=${encodeURIComponent(personId)}`,
        { token: peopleOnly.token },
      )
      expect(interactionsControl.status(), 'control /interactions without interactions.view').toBe(403)

      // 2. Regression: /email-threads MUST return 403 without customers.interactions.view.
      const threadsDenied = await apiRequest(
        request,
        'GET',
        `/api/customers/people/${encodeURIComponent(personId)}/email-threads`,
        { token: peopleOnly.token },
      )
      expect(threadsDenied.status(), '/email-threads without interactions.view').toBe(403)

      // Positive control: /email-threads returns 200 with both people.view and interactions.view.
      const threadsAllowed = await apiRequest(
        request,
        'GET',
        `/api/customers/people/${encodeURIComponent(personId)}/email-threads`,
        { token: coworker.token },
      )
      expect(threadsAllowed.status(), '/email-threads with interactions.view').toBe(200)
      expect(threadsAllowed.headers()['cache-control']).toBe('private, no-store')

      // 3. Seed owner's private email on the linked company.
      const privateEmailId = await createInteractionFixture(request, owner.token, {
        entityId: companyId,
        interactionType: 'email',
        status: 'done',
        occurredAt: PRIVATE_EMAIL_AT,
        title: `Private email ${marker}`,
        visibility: 'private',
      })
      interactionIds.push(privateEmailId)

      const readEnriched = async (token: string) => {
        const response = await apiRequest(
          request,
          'GET',
          `/api/customers/people/${encodeURIComponent(personId!)}/companies/enriched?sort=recent`,
          { token },
        )
        expect(response.status(), 'GET /companies/enriched').toBe(200)
        expect(response.headers()['cache-control']).toBe('private, no-store')
        const body = await readJsonSafe<{ items?: EnrichedCompanyRow[] }>(response)
        const row = body?.items?.find((item) => item.companyId === companyId)
        expect(row, 'expected linked company in enriched response').toBeDefined()
        return row!
      }

      // Owner sees their own private email timestamp; coworker, superadmin, and no-interactions viewer see null.
      expect((await readEnriched(owner.token)).lastContactAt).toBe(PRIVATE_EMAIL_AT)
      expect((await readEnriched(coworker.token)).lastContactAt).toBeNull()
      expect((await readEnriched(superadminToken)).lastContactAt).toBeNull()
      expect((await readEnriched(peopleCompaniesOnly.token)).lastContactAt).toBeNull()

      // Add an older completed meeting on the same company.
      const meetingId = await createInteractionFixture(request, owner.token, {
        entityId: companyId,
        interactionType: 'meeting',
        status: 'done',
        occurredAt: MEETING_AT,
        title: `Visible meeting ${marker}`,
      })
      interactionIds.push(meetingId)

      // Owner still sees newer private email; coworker & superadmin see older meeting;
      // people+companies viewer without interactions.view STILL sees null.
      expect((await readEnriched(owner.token)).lastContactAt).toBe(PRIVATE_EMAIL_AT)
      expect((await readEnriched(coworker.token)).lastContactAt).toBe(MEETING_AT)
      expect((await readEnriched(superadminToken)).lastContactAt).toBe(MEETING_AT)
      expect((await readEnriched(peopleCompaniesOnly.token)).lastContactAt).toBeNull()

      // 4. UI verification: people-only viewer gets no Emails tab and zero /email-threads requests.
      await acknowledgeGlobalNotices(page)
      await peopleOnly.openSession(page)

      const forbiddenPaths: string[] = []
      page.on('request', (outgoing) => {
        const { pathname } = new URL(outgoing.url())
        if (pathname === `/api/customers/people/${personId}/email-threads`) {
          forbiddenPaths.push(pathname)
        }
      })

      const personLoaded = page.waitForResponse((response) =>
        new URL(response.url()).pathname === `/api/customers/people/${personId}` && response.ok(),
      )
      await page.goto(`/backend/customers/people-v2/${personId}?tab=emails`)
      await personLoaded
      await expect(page.getByRole('heading', { name: personName })).toBeVisible()
      await expect(page.getByRole('tab', { name: 'Emails', exact: true })).toHaveCount(0)
      expect(forbiddenPaths).toEqual([])
      if (process.env.PW_CAPTURE_SCREENSHOTS === '1') {
        await page.screenshot({ path: testInfo.outputPath('13962-people-only-no-emails-tab.png'), fullPage: true })
      }

      // 5. UI verification: people+companies viewer (no interactions.view) sees company card with "—" for LAST CONTACT.
      await peopleCompaniesOnly.openSession(page)

      const enrichedLoaded = page.waitForResponse((response) =>
        new URL(response.url()).pathname === `/api/customers/people/${personId}/companies/enriched` && response.ok(),
      )
      await page.goto(`/backend/customers/people-v2/${personId}?tab=companies`)
      await enrichedLoaded
      const companiesPanel = page.getByRole('tabpanel')
      await expect(companiesPanel.getByText(companyName, { exact: true })).toBeVisible()
      const lastContactColumn = companiesPanel.getByText('LAST CONTACT', { exact: true }).locator('..')
      await expect(lastContactColumn).toContainText('—')
      await expect(page.getByRole('tab', { name: 'Emails', exact: true })).toHaveCount(0)
      expect(forbiddenPaths).toEqual([])
      if (process.env.PW_CAPTURE_SCREENSHOTS === '1') {
        await page.screenshot({ path: testInfo.outputPath('13962-companies-no-interactions-last-contact-hidden.png'), fullPage: true })
      }

      // 6. UI verification: owner (with interactions.view) sees Emails tab (200) and real LAST CONTACT value.
      await owner.openSession(page)

      const ownerEnrichedLoaded = page.waitForResponse((response) =>
        new URL(response.url()).pathname === `/api/customers/people/${personId}/companies/enriched` && response.ok(),
      )
      await page.goto(`/backend/customers/people-v2/${personId}?tab=companies`)
      await ownerEnrichedLoaded
      await expect(companiesPanel.getByText(companyName, { exact: true })).toBeVisible()
      await expect(companiesPanel.getByText('LAST CONTACT', { exact: true }).locator('..')).not.toContainText('—')
      await expect(page.getByRole('tab', { name: 'Emails', exact: true })).toBeVisible()
      if (process.env.PW_CAPTURE_SCREENSHOTS === '1') {
        await page.screenshot({ path: testInfo.outputPath('13962-owner-companies-last-contact-visible.png'), fullPage: true })
      }

      const ownerThreadsLoaded = page.waitForResponse((response) =>
        new URL(response.url()).pathname === `/api/customers/people/${personId}/email-threads` && response.ok(),
      )
      await page.getByRole('tab', { name: 'Emails', exact: true }).click()
      await ownerThreadsLoaded
      await expect(page.getByRole('tab', { name: 'Emails', exact: true })).toHaveAttribute('aria-selected', 'true')
      if (process.env.PW_CAPTURE_SCREENSHOTS === '1') {
        await page.screenshot({ path: testInfo.outputPath('13962-owner-emails-tab-allowed.png'), fullPage: true })
      }
    } finally {
      for (const interactionId of interactionIds) {
        if (owner) {
          await deleteEntityIfExists(request, owner.token, '/api/customers/interactions', interactionId)
        }
      }
      await deleteEntityIfExists(request, adminToken, '/api/customers/people', personId)
      await deleteEntityIfExists(request, adminToken, '/api/customers/companies', companyId)
      await peopleCompaniesOnly?.cleanup()
      await peopleOnly?.cleanup()
      await coworker?.cleanup()
      await owner?.cleanup()
    }
  })
})
