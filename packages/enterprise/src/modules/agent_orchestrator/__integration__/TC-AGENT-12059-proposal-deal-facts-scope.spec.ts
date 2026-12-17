import { expect, test, type Browser, type Page } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { createDealFixture } from '@open-mercato/core/helpers/integration/crmFixtures'
import { getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { FIXTURE_PASSWORD, uniqueStamp } from './helpers/agentAccessFixtures'
import {
  deleteAgentOrchestratorRowsForOrganization,
  insertAgentProposalFixtures,
  insertAgentRunFixtures,
} from './helpers/agentPerfFixtures'

/**
 * TC-AGENT-12059-proposal-deal-facts-scope (Issue #12059).
 *
 * Verifies through the real Next.js request path (UI + `/api/customers/deals?ids=...&pageSize=1`)
 * that `FactsGrid` in both the Caseload inbox decision pane and the standalone proposal detail
 * page resolves a CRM deal title ONLY when the viewer has `customers.deals.view` AND is in the
 * deal's organization:
 *   1. Same-org viewer with `customers.deals.view`: resolves the deal title and exposes both
 *      the full title and full UUID in the tooltip in both views.
 *   2. Same-org viewer WITHOUT `customers.deals.view`: `/api/customers/deals` rejects with 403;
 *      proposal facts fall back to the short 8-char deal ref and never reveal the deal title.
 *   3. Different-org viewer WITH `customers.deals.view`: `/api/customers/deals?ids=<orgA-deal>`
 *      returns empty items; proposal facts fall back to the short ref and never leak orgA's title.
 */

const AGENT_ID = 'qa.deal_facts_fallback'

async function loginAs(page: Page, email: string, password: string): Promise<void> {
  await page.goto('/login', { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('form[data-auth-ready="1"]', { state: 'visible', timeout: 10_000 })
  await page.getByLabel('Email').fill(email)
  await page.getByLabel('Password', { exact: true }).fill(password)
  await page.getByLabel('Password', { exact: true }).press('Enter')
  await expect(page).toHaveURL(/\/backend/, { timeout: 15_000 })
}

async function withLoggedInPage<T>(
  browser: Browser,
  email: string,
  password: string,
  fn: (page: Page) => Promise<T>,
): Promise<T> {
  const context = await browser.newContext()
  const page = await context.newPage()
  try {
    await loginAs(page, email, password)
    return await fn(page)
  } finally {
    await context.close()
  }
}

test.describe('TC-AGENT-12059: proposal facts deal lookup enforces CRM permissions and organization scope', () => {
  test('same-org viewer with deals.view sees title + tooltip; denied and cross-org viewers see short ref only', async ({
    browser,
    request,
  }, testInfo) => {
    test.slow()
    expect(process.env.DATABASE_URL?.trim(), 'The integration runner must provide its database').toBeTruthy()

    const superadminToken = await getAuthToken(request, 'superadmin')
    const { tenantId } = getTokenScope(await getAuthToken(request, 'admin'))
    expect(tenantId).toBeTruthy()

    const stamp = uniqueStamp()
    const secretDealTitle = `Confidential Enterprise Renewal ${stamp}`
    const roleIds: string[] = []
    const userIds: string[] = []
    let orgAId: string | null = null
    let orgBId: string | null = null
    let dealAId: string | null = null
    let orgADealAdminToken: string | null = null

    const createActor = async (label: string, organizationId: string, features: string[]) => {
      const roleId = await createRoleFixture(request, superadminToken, {
        name: `qa-tc-12059-${label}-${stamp}`,
        tenantId,
      })
      roleIds.push(roleId)
      await setRoleAclFeatures(request, superadminToken, {
        roleId,
        features,
        organizations: [organizationId],
      })
      const email = `qa-tc-12059-${label}-${stamp}@example.com`
      const userId = await createUserFixture(request, superadminToken, {
        email,
        password: FIXTURE_PASSWORD,
        organizationId,
        roles: [roleId],
        name: `QA 12059 ${label}`,
      })
      userIds.push(userId)
      const token = await getAuthToken(request, email, FIXTURE_PASSWORD)
      return { email, userId, roleId, token }
    }

    try {
      orgAId = await createOrganizationFixture(request, superadminToken, {
        name: `QA TC-12059 Org A ${stamp}`,
        tenantId,
      })
      orgBId = await createOrganizationFixture(request, superadminToken, {
        name: `QA TC-12059 Org B ${stamp}`,
        tenantId,
      })

      const dealCreator = await createActor('deal-creator', orgAId, [
        'customers.deals.view',
        'customers.deals.manage',
      ])
      orgADealAdminToken = dealCreator.token
      dealAId = await createDealFixture(request, dealCreator.token, {
        title: secretDealTitle,
      })
      const shortRef = dealAId.slice(0, 8).toUpperCase()

      const allowedViewer = await createActor('allowed', orgAId, [
        'agent_orchestrator.proposals.view',
        'agent_orchestrator.agents.view',
        'agent_orchestrator.trace.view',
        'customers.deals.view',
      ])
      const deniedViewer = await createActor('no-crm', orgAId, [
        'agent_orchestrator.proposals.view',
        'agent_orchestrator.agents.view',
        'agent_orchestrator.trace.view',
      ])
      const crossOrgViewer = await createActor('other-org', orgBId, [
        'agent_orchestrator.proposals.view',
        'agent_orchestrator.agents.view',
        'agent_orchestrator.trace.view',
        'customers.deals.view',
      ])

      const now = new Date()
      const [runAId] = await insertAgentRunFixtures([
        {
          tenantId,
          organizationId: orgAId,
          agentId: AGENT_ID,
          input: { dealId: dealAId, region: 'EMEA' },
          createdAt: now,
        },
      ])
      const [proposalAId] = await insertAgentProposalFixtures([
        {
          tenantId,
          organizationId: orgAId,
          agentId: AGENT_ID,
          runId: runAId,
          disposition: 'pending',
          createdAt: now,
        },
      ])

      const [runBId] = await insertAgentRunFixtures([
        {
          tenantId,
          organizationId: orgBId,
          agentId: AGENT_ID,
          input: { dealId: dealAId, region: 'APAC' },
          createdAt: now,
        },
      ])
      const [proposalBId] = await insertAgentProposalFixtures([
        {
          tenantId,
          organizationId: orgBId,
          agentId: AGENT_ID,
          runId: runBId,
          disposition: 'pending',
          createdAt: now,
        },
      ])

      // 1. Direct API checks through the real request path
      const allowedApi = await apiRequest(
        request,
        'GET',
        `/api/customers/deals?ids=${encodeURIComponent(dealAId)}&pageSize=1`,
        { token: allowedViewer.token },
      )
      const allowedBody = await readJsonSafe<{ items?: Array<{ id?: string; title?: string }> }>(allowedApi)
      expect(allowedApi.status()).toBe(200)
      expect(allowedBody?.items).toEqual([expect.objectContaining({ id: dealAId, title: secretDealTitle })])

      const deniedApi = await apiRequest(
        request,
        'GET',
        `/api/customers/deals?ids=${encodeURIComponent(dealAId)}&pageSize=1`,
        { token: deniedViewer.token },
      )
      expect(deniedApi.status()).toBe(403)
      expect(await deniedApi.text()).not.toContain(secretDealTitle)

      const crossOrgApi = await apiRequest(
        request,
        'GET',
        `/api/customers/deals?ids=${encodeURIComponent(dealAId)}&pageSize=1`,
        { token: crossOrgViewer.token },
      )
      const crossOrgBody = await readJsonSafe<{ items?: unknown[] }>(crossOrgApi)
      expect(crossOrgApi.status()).toBe(200)
      expect(crossOrgBody?.items ?? []).toHaveLength(0)

      // 2. Same-scope allowed viewer sees resolved deal title & full tooltip in BOTH views
      await withLoggedInPage(browser, allowedViewer.email, FIXTURE_PASSWORD, async (page) => {
        await page.goto('/backend/caseload', { waitUntil: 'domcontentloaded' })
        const inboxDeal = page.getByText(secretDealTitle, { exact: true })
        await expect(inboxDeal).toBeVisible({ timeout: 15_000 })
        await expect(inboxDeal).toHaveAttribute('title', `${secretDealTitle} (${dealAId})`)
        await testInfo.attach('caseload-inbox-allowed', { body: await page.screenshot({ fullPage: true }), contentType: 'image/png' })

        await page.goto(`/backend/caseload/${encodeURIComponent(proposalAId)}`, { waitUntil: 'domcontentloaded' })
        const detailDeal = page.getByText(secretDealTitle, { exact: true })
        await expect(detailDeal).toBeVisible({ timeout: 15_000 })
        await expect(detailDeal).toHaveAttribute('title', `${secretDealTitle} (${dealAId})`)
        await testInfo.attach('proposal-detail-allowed', { body: await page.screenshot({ fullPage: true }), contentType: 'image/png' })
        await page.context().addCookies([{ name: 'locale', value: 'pl', url: new URL(page.url()).origin }])
        await page.reload({ waitUntil: 'domcontentloaded' })
        await expect(page.getByText('Szansa sprzedaży', { exact: true })).toBeVisible()
        await expect(page.getByText(secretDealTitle, { exact: true })).toBeVisible()
        await expect(page.getByRole('button', { name: 'Otwórz pełny ślad', exact: true })).toBeInViewport()
        await expect(page.getByRole('button', { name: 'Powrót do kolejki zadań', exact: true })).toBeInViewport()
        await testInfo.attach('proposal-detail-pl', { body: await page.screenshot({ fullPage: true }), contentType: 'image/png' })
        await page.setViewportSize({ width: 390, height: 844 })
        await expect(page.getByText(secretDealTitle, { exact: true })).toBeVisible()
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
        await expect(page.getByRole('button', { name: 'Otwórz pełny ślad', exact: true })).toBeInViewport({ ratio: 1 })
        await expect(page.getByRole('button', { name: 'Powrót do kolejki zadań', exact: true })).toBeInViewport({ ratio: 1 })
        await testInfo.attach('proposal-detail-mobile-pl', { body: await page.screenshot({ fullPage: true }), contentType: 'image/png' })
      })

      // 3. Viewer without CRM deal read access sees only short ref, never the deal title
      await withLoggedInPage(browser, deniedViewer.email, FIXTURE_PASSWORD, async (page) => {
        const lookupPromise = page.waitForResponse(
          (res) => res.url().includes('/api/customers/deals') && res.status() === 403,
          { timeout: 15_000 },
        )
        await page.goto(`/backend/caseload/${encodeURIComponent(proposalAId)}`, { waitUntil: 'domcontentloaded' })
        await lookupPromise
        const fallbackRef = page.getByText(shortRef, { exact: true })
        await expect(fallbackRef).toBeVisible({ timeout: 10_000 })
        await expect(fallbackRef).toHaveAttribute('title', dealAId!)
        await expect(page.getByText(secretDealTitle)).toHaveCount(0)
        await testInfo.attach('proposal-detail-denied', { body: await page.screenshot({ fullPage: true }), contentType: 'image/png' })
      })

      // 4. Viewer in another organization sees only short ref, never orgA's deal title
      await withLoggedInPage(browser, crossOrgViewer.email, FIXTURE_PASSWORD, async (page) => {
        const lookupPromise = page.waitForResponse(
          (res) => res.url().includes('/api/customers/deals') && res.status() === 200,
          { timeout: 15_000 },
        )
        await page.goto(`/backend/caseload/${encodeURIComponent(proposalBId)}`, { waitUntil: 'domcontentloaded' })
        await lookupPromise
        const fallbackRef = page.getByText(shortRef, { exact: true })
        await expect(fallbackRef).toBeVisible({ timeout: 10_000 })
        await expect(fallbackRef).toHaveAttribute('title', dealAId!)
        await expect(page.getByText(secretDealTitle)).toHaveCount(0)
        await testInfo.attach('proposal-detail-wrong-org', { body: await page.screenshot({ fullPage: true }), contentType: 'image/png' })
      })
    } finally {
      await deleteAgentOrchestratorRowsForOrganization(orgAId).catch(() => {})
      await deleteAgentOrchestratorRowsForOrganization(orgBId).catch(() => {})
      if (dealAId && orgADealAdminToken) {
        await apiRequest(request, 'DELETE', `/api/customers/deals?id=${encodeURIComponent(dealAId)}`, {
          token: orgADealAdminToken,
        }).catch(() => {})
      }
      for (const userId of userIds) await deleteUserIfExists(request, superadminToken, userId).catch(() => {})
      for (const roleId of roleIds) await deleteRoleIfExists(request, superadminToken, roleId).catch(() => {})
      await deleteOrganizationIfExists(request, superadminToken, orgAId).catch(() => {})
      await deleteOrganizationIfExists(request, superadminToken, orgBId).catch(() => {})
    }
  })
})
