import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import {
  createCompanyFixture,
  createPersonFixture,
  deleteEntityIfExists,
} from '@open-mercato/core/helpers/integration/crmFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenContext } from '@open-mercato/core/helpers/integration/generalFixtures'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'
import {
  allowRecordingAgain,
  createOrganizationInTenant,
  createQuoteWithLines,
  createStaffUserWithFeatures,
  createTrackedQuote,
  createVisitorRequest,
  deleteOrganizationQuietly,
  deleteQuoteQuietly,
  deleteQuoteViewData,
  deleteStaffUser,
  deleteVisitRowsByIds,
  eraseQuoteViews,
  existingVisitIds,
  insertObjectionRow,
  insertVisitRow,
  markQuoteSent,
  putQuoteCustomerSettings,
  QUOTE_VIEW_UI,
  QUOTE_VIEWS_PATH,
  readBody,
  readObjectionRows,
  readVisitRows,
  scopeCookie,
  scopedApiRequest,
  startVisit,
  type QuoteViewsList,
  type StaffUserFixture,
  withQuoteCustomerSettings,
} from './helpers/quoteViews'

export const integrationMeta = { dependsOnModules: ['sales', 'customers', 'audit_logs'] }

/**
 * TC-SALES-QV-015: data-subject access and erasure of visit data.
 * Spec: .ai/specs/2026-12-02-sales-quote-view-tracking-and-pdf.md (Privacy › Access (Art. 15), Erasure (Art. 17))
 *
 * Covers: `GET /api/sales/quote-views?customerUserId=` answers 403 for a default employee, lists
 * DB-fixture rows with that `customer_user_id` across documents for an admin, and returns nothing
 * for an unknown id; `DELETE /api/sales/quote-views` removes all visits of a quote, keeps its
 * objections (a later start in notice mode is still not recorded) and writes an audit entry with
 * counts only; deleting a customer person (and, separately, a company) removes visits of its
 * quotes inside the reconcile subscribers, which also null `customer_entity_id`; deleting the
 * person who is the contact of a company quote removes that quote's visits; a visit whose
 * `viewer_person_entity_id` is the deleted person is removed; the tab's "Delete view data" dialog
 * erases from the UI; the erasure and allow-again routes answer 403 for a default employee and for
 * a user with `sales.quote_views.manage` but without `sales.quotes.manage`, and 404 for another
 * organization's quote; `PUT` settings answers 403 without `sales.quote_views.manage`.
 * The portal-visit case lives in TC-SALES-QV-015b (PR 2).
 */
const ACTIONS_PATH = '/api/audit_logs/audit-logs/actions'

async function readQuoteCustomerEntityId(quoteId: string): Promise<string | null> {
  return withClient(async (client) => {
    const result = await client.query<{ customer_entity_id: string | null }>(
      'select customer_entity_id from sales_quotes where id = $1',
      [quoteId],
    )
    return result.rows[0]?.customer_entity_id ?? null
  })
}

async function readPersonProfileId(personEntityId: string): Promise<string> {
  return withClient(async (client) => {
    const result = await client.query<{ id: string }>('select id from customer_people where entity_id = $1', [personEntityId])
    expect(result.rows, 'the person fixture has a profile row').toHaveLength(1)
    return result.rows[0].id
  })
}

async function setQuoteContact(quoteId: string, contactId: string): Promise<void> {
  await withClient(async (client) => {
    await client.query('update sales_quotes set customer_contact_id = $2 where id = $1', [quoteId, contactId])
  })
}

test.describe('TC-SALES-QV-015: access and erasure', () => {
  test('access request by portal user id', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const employeeToken = await getAuthToken(request, 'employee')
    const { tenantId, organizationId } = getTokenContext(adminToken)
    const customerUserId = randomUUID()
    const otherUserId = randomUUID()
    const quoteIds: string[] = []
    try {
      const first = await createQuoteWithLines(request, adminToken)
      const second = await createQuoteWithLines(request, adminToken)
      quoteIds.push(first, second)
      const firstVisit = await insertVisitRow({ tenantId, organizationId, quoteId: first, channel: 'portal', customerUserId })
      const secondVisit = await insertVisitRow({ tenantId, organizationId, quoteId: second, channel: 'portal', customerUserId })
      await insertVisitRow({ tenantId, organizationId, quoteId: second, channel: 'portal', customerUserId: otherUserId })
      await insertVisitRow({ tenantId, organizationId, quoteId: first })

      const path = `${QUOTE_VIEWS_PATH}?customerUserId=${customerUserId}&page=1&pageSize=20`
      const forbidden = await apiRequest(request, 'GET', path, { token: employeeToken })
      expect(forbidden.status(), 'a default employee lacks sales.quote_views.manage').toBe(403)

      const listed = await apiRequest(request, 'GET', path, { token: adminToken })
      expect(listed.status()).toBe(200)
      const body = await readBody<QuoteViewsList>(listed)
      expect(body.items.map((item) => item.id).sort()).toEqual([firstVisit, secondVisit].sort())
      expect(body.total).toBe(2)
      expect(body.items.map((item) => item.quoteId ?? null).sort(), 'rows carry their document ids').toEqual([first, second].sort())
      expect(body.summary, 'the access form omits the KPI aggregates').toBeUndefined()

      const unknown = await apiRequest(request, 'GET', `${QUOTE_VIEWS_PATH}?customerUserId=${randomUUID()}`, { token: adminToken })
      expect(unknown.status()).toBe(200)
      const unknownBody = await readBody<QuoteViewsList>(unknown)
      expect(unknownBody.items).toEqual([])
      expect(unknownBody.total).toBe(0)
    } finally {
      await deleteQuoteViewData(quoteIds)
      for (const id of quoteIds) await deleteQuoteQuietly(request, adminToken, id)
    }
  })

  test('staff erasure keeps objections and is audit-logged with counts only', async ({ request, browser }) => {
    test.slow()
    const adminToken = await getAuthToken(request, 'admin')
    const { tenantId, organizationId } = getTokenContext(adminToken)
    const visitor = await createVisitorRequest(browser)
    let quoteId: string | null = null
    try {
      await withQuoteCustomerSettings(request, adminToken, { trackingMode: 'notice' }, async () => {
        const tracked = await createTrackedQuote(request, adminToken)
        quoteId = tracked.quoteId
        const visitIds = [
          await insertVisitRow({ tenantId, organizationId, quoteId }),
          await insertVisitRow({ tenantId, organizationId, quoteId, startedSecondsAgo: 7_200 }),
        ]
        await insertObjectionRow({ tenantId, organizationId, quoteId })
        const startedAt = new Date(Date.now() - 2_000).toISOString()

        const erase = await eraseQuoteViews(request, adminToken, 'quote', quoteId)
        expect(erase.status()).toBe(200)
        expect(await readBody<{ deletedVisits?: number }>(erase)).toEqual({ deletedVisits: 2 })
        expect(await readVisitRows(quoteId)).toHaveLength(0)
        expect(await readObjectionRows(quoteId), 'erasure never deletes objections').toHaveLength(1)

        const start = await startVisit(visitor, { token: tracked.publicToken, activeSeconds: 5, tabSeconds: 5, maxScrollPercent: 0 })
        expect(start.status(), 'the kept objection still stops recording').toBe(204)
        expect(await readVisitRows(quoteId)).toHaveLength(0)

        await expect
          .poll(async () => {
            const response = await apiRequest(
              request,
              'GET',
              `${ACTIONS_PATH}?resourceId=${encodeURIComponent(quoteId!)}&after=${encodeURIComponent(startedAt)}&pageSize=50`,
              { token: adminToken },
            )
            if (response.status() !== 200) return `status ${response.status()}`
            const items = (await readBody<{ items?: Array<Record<string, unknown>> }>(response)).items ?? []
            const entry = items.find((item) => JSON.stringify(item).includes('deletedVisits'))
            if (!entry) return 'missing'
            const serialized = JSON.stringify(entry)
            return visitIds.some((id) => serialized.includes(id)) ? 'contains visit ids' : 'counts only'
          }, { message: 'the erasure writes one audit entry with counts only' })
          .toBe('counts only')
      })
    } finally {
      await visitor.dispose()
      await deleteQuoteViewData([quoteId])
      await deleteQuoteQuietly(request, adminToken, quoteId)
    }
  })

  test('erasure, allow-again and settings feature gates', async ({ request }) => {
    test.slow()
    const adminToken = await getAuthToken(request, 'admin')
    const employeeToken = await getAuthToken(request, 'employee')
    const superadminToken = await getAuthToken(request, 'superadmin')
    const { tenantId, organizationId } = getTokenContext(adminToken)
    let quoteId: string | null = null
    let siblingOrganizationId: string | null = null
    let siblingQuoteId: string | null = null
    let siblingCookie = ''
    let manageWithoutQuotes: StaffUserFixture | null = null
    let homeOnly: StaffUserFixture | null = null
    let settingsOnly: StaffUserFixture | null = null
    try {
      quoteId = await createQuoteWithLines(request, adminToken)
      await markQuoteSent(quoteId)
      await insertVisitRow({ tenantId, organizationId, quoteId })
      await insertObjectionRow({ tenantId, organizationId, quoteId })

      expect((await eraseQuoteViews(request, employeeToken, 'quote', quoteId)).status(), 'employee erasure').toBe(403)
      expect((await allowRecordingAgain(request, employeeToken, quoteId)).status(), 'employee allow-again').toBe(403)

      manageWithoutQuotes = await createStaffUserWithFeatures(request, adminToken, {
        tenantId,
        organizationId,
        features: ['sales.quote_views.view', 'sales.quote_views.manage', 'sales.quotes.view'],
      })
      expect((await eraseQuoteViews(request, manageWithoutQuotes.token, 'quote', quoteId)).status()).toBe(403)
      expect((await allowRecordingAgain(request, manageWithoutQuotes.token, quoteId)).status()).toBe(403)
      expect(await readVisitRows(quoteId)).toHaveLength(1)
      expect(await readObjectionRows(quoteId)).toHaveLength(1)

      siblingOrganizationId = await createOrganizationInTenant(request, superadminToken, tenantId, `QA QV-015 Sibling ${Date.now()}`)
      siblingCookie = scopeCookie(tenantId, siblingOrganizationId)
      siblingQuoteId = await createQuoteWithLines(request, superadminToken, { cookie: siblingCookie })
      await insertVisitRow({ tenantId, organizationId: siblingOrganizationId, quoteId: siblingQuoteId })
      await insertObjectionRow({ tenantId, organizationId: siblingOrganizationId, quoteId: siblingQuoteId })
      homeOnly = await createStaffUserWithFeatures(request, adminToken, {
        tenantId,
        organizationId,
        features: ['sales.*'],
        organizations: [organizationId],
      })
      expect((await eraseQuoteViews(request, homeOnly.token, 'quote', siblingQuoteId)).status()).toBe(404)
      expect((await allowRecordingAgain(request, homeOnly.token, siblingQuoteId)).status()).toBe(404)
      expect(await readVisitRows(siblingQuoteId)).toHaveLength(1)
      expect(await readObjectionRows(siblingQuoteId)).toHaveLength(1)

      const allowed = await allowRecordingAgain(request, adminToken, quoteId)
      expect(allowed.status()).toBe(200)
      expect(await readBody<{ deletedObjections?: number }>(allowed)).toEqual({ deletedObjections: 1 })

      settingsOnly = await createStaffUserWithFeatures(request, adminToken, {
        tenantId,
        organizationId,
        features: ['sales.settings.manage'],
      })
      const settingsUser = settingsOnly
      await withQuoteCustomerSettings(request, adminToken, { trackingMode: 'off' }, async (stored) => {
        const response = await putQuoteCustomerSettings(
          request,
          settingsUser.token,
          { trackingMode: 'notice', retentionDays: stored.retentionDays, privacyPolicyUrl: stored.privacyPolicyUrl },
          { updatedAt: stored.updatedAt },
        )
        expect(response.status(), 'switching recording on needs sales.quote_views.manage').toBe(403)
        const employeePut = await scopedApiRequest(request, 'PUT', '/api/sales/settings/quote-customer', {
          token: employeeToken,
          data: { trackingMode: 'notice', retentionDays: stored.retentionDays, privacyPolicyUrl: stored.privacyPolicyUrl },
        })
        expect(employeePut.status()).toBe(403)
      })
    } finally {
      await deleteStaffUser(request, adminToken, manageWithoutQuotes)
      await deleteStaffUser(request, adminToken, homeOnly)
      await deleteStaffUser(request, adminToken, settingsOnly)
      await deleteQuoteViewData([quoteId, siblingQuoteId])
      await deleteQuoteQuietly(request, adminToken, quoteId)
      await deleteQuoteQuietly(request, superadminToken, siblingQuoteId, siblingCookie)
      await deleteOrganizationQuietly(request, superadminToken, siblingOrganizationId)
    }
  })

  test('deleting a customer person or company erases the visits of its quotes', async ({ request }) => {
    test.setTimeout(180_000)
    const adminToken = await getAuthToken(request, 'admin')
    const { tenantId, organizationId } = getTokenContext(adminToken)
    const stamp = Date.now()
    let personId: string | null = null
    let contactCompanyId: string | null = null
    let deletedCompanyId: string | null = null
    const quoteIds: string[] = []
    const fixtureVisitIds: string[] = []
    try {
      personId = await createPersonFixture(request, adminToken, {
        firstName: 'QA',
        lastName: `Viewer ${stamp}`,
        displayName: `QA Viewer ${stamp}`,
      })
      const personProfileId = await readPersonProfileId(personId)
      contactCompanyId = await createCompanyFixture(request, adminToken, `QA QV-015 Contact Co ${stamp}`)
      deletedCompanyId = await createCompanyFixture(request, adminToken, `QA QV-015 Deleted Co ${stamp}`)

      const personQuote = await createQuoteWithLines(request, adminToken, { data: { customerEntityId: personId } })
      const contactQuote = await createQuoteWithLines(request, adminToken, { data: { customerEntityId: contactCompanyId } })
      await setQuoteContact(contactQuote, personProfileId)
      const viewerQuote = await createQuoteWithLines(request, adminToken)
      const companyQuote = await createQuoteWithLines(request, adminToken, { data: { customerEntityId: deletedCompanyId } })
      const untouchedQuote = await createQuoteWithLines(request, adminToken, { data: { customerEntityId: contactCompanyId } })
      quoteIds.push(personQuote, contactQuote, viewerQuote, companyQuote, untouchedQuote)

      const personVisits = [
        await insertVisitRow({ tenantId, organizationId, quoteId: personQuote }),
        await insertVisitRow({ tenantId, organizationId, quoteId: personQuote, startedSecondsAgo: 600 }),
      ]
      const contactVisit = await insertVisitRow({ tenantId, organizationId, quoteId: contactQuote })
      const viewerVisit = await insertVisitRow({
        tenantId,
        organizationId,
        quoteId: viewerQuote,
        channel: 'portal',
        customerUserId: randomUUID(),
        viewerPersonEntityId: personId,
      })
      const companyVisit = await insertVisitRow({ tenantId, organizationId, quoteId: companyQuote })
      const untouchedVisit = await insertVisitRow({ tenantId, organizationId, quoteId: untouchedQuote })
      const personObjection = await insertObjectionRow({ tenantId, organizationId, quoteId: personQuote })
      fixtureVisitIds.push(...personVisits, contactVisit, viewerVisit, companyVisit, untouchedVisit, personObjection)

      await deleteEntityIfExists(request, adminToken, '/api/customers/people', personId)
      personId = null
      await drainIntegrationQueue('events')
      await expect
        .poll(async () => (await existingVisitIds([...personVisits, contactVisit, viewerVisit])).length, {
          timeout: 30_000,
          message: 'the person reconcile subscriber erases visits of the person, the contact quote and the viewer row',
        })
        .toBe(0)
      expect(await readQuoteCustomerEntityId(personQuote), 'the same handler still nulls the customer key').toBeNull()
      expect(await readObjectionRows(personQuote), 'objections are not erased').toHaveLength(1)
      expect(await existingVisitIds([companyVisit, untouchedVisit])).toHaveLength(2)

      await deleteEntityIfExists(request, adminToken, '/api/customers/companies', deletedCompanyId)
      deletedCompanyId = null
      await drainIntegrationQueue('events')
      await expect
        .poll(async () => (await existingVisitIds([companyVisit])).length, {
          timeout: 30_000,
          message: 'the company reconcile subscriber erases visits of its quotes',
        })
        .toBe(0)
      expect(await readQuoteCustomerEntityId(companyQuote)).toBeNull()
      expect(await existingVisitIds([untouchedVisit]), 'visits of other customers stay').toEqual([untouchedVisit])
    } finally {
      await deleteVisitRowsByIds(fixtureVisitIds)
      await deleteQuoteViewData(quoteIds)
      for (const id of quoteIds) await deleteQuoteQuietly(request, adminToken, id)
      await deleteEntityIfExists(request, adminToken, '/api/customers/people', personId)
      await deleteEntityIfExists(request, adminToken, '/api/customers/companies', deletedCompanyId)
      await deleteEntityIfExists(request, adminToken, '/api/customers/companies', contactCompanyId)
    }
  })

  test('the Customer views tab erases the visits of the quote', async ({ page, request }) => {
    test.setTimeout(120_000)
    const adminToken = await getAuthToken(request, 'admin')
    const { tenantId, organizationId } = getTokenContext(adminToken)
    let quoteId: string | null = null
    try {
      await withQuoteCustomerSettings(request, adminToken, { trackingMode: 'notice' }, async () => {
        quoteId = await createQuoteWithLines(request, adminToken)
        await markQuoteSent(quoteId)
        await insertVisitRow({ tenantId, organizationId, quoteId })
        await insertVisitRow({ tenantId, organizationId, quoteId, startedSecondsAgo: 900 })

        await login(page, 'admin')
        await page.goto(`/backend/sales/quotes/${encodeURIComponent(quoteId)}`, { waitUntil: 'domcontentloaded' })
        await page.getByRole('button', { name: QUOTE_VIEW_UI.tabButton, exact: true }).click()
        await expect(page.getByText(QUOTE_VIEW_UI.publicLinkChannel).first()).toBeVisible()
        await page.getByRole('button', { name: QUOTE_VIEW_UI.eraseButton }).click()
        const confirm = page.getByRole('alertdialog').or(page.getByRole('dialog')).first()
        await expect(confirm).toBeVisible()
        const erased = page.waitForResponse(
          (response) => new URL(response.url()).pathname === QUOTE_VIEWS_PATH && response.request().method() === 'DELETE',
        )
        await page.keyboard.press('ControlOrMeta+Enter')
        expect((await erased).status()).toBe(200)
        expect(await readVisitRows(quoteId)).toHaveLength(0)
        await expect(page.getByText(QUOTE_VIEW_UI.publicLinkChannel)).toHaveCount(0)
      })
    } finally {
      await deleteQuoteViewData([quoteId])
      await deleteQuoteQuietly(request, adminToken, quoteId)
    }
  })
})
