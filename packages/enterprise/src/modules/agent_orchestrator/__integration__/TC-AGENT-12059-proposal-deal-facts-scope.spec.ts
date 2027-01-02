import { expect, test, type APIRequestContext, type Browser, type Page } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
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

type ProposalFixture = {
  viewer: { email: string; userId: string; roleId: string; token: string }
  dealAId: string
  secretDealTitle: string
  shortRef: string
  proposalId: string
}

async function withProposalFixture(
  request: APIRequestContext,
  kind: 'allowed' | 'denied' | 'cross-org',
  exercise: (fixture: ProposalFixture) => Promise<void>,
): Promise<void> {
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
    if (kind === 'cross-org') {
      orgBId = await createOrganizationFixture(request, superadminToken, {
        name: `QA TC-12059 Org B ${stamp}`,
        tenantId,
      })
    }

    const dealCreator = await createActor('deal-creator', orgAId, [
      'customers.deals.view',
      'customers.deals.manage',
    ])
    orgADealAdminToken = dealCreator.token
    dealAId = await createDealFixture(request, dealCreator.token, {
      title: secretDealTitle,
    })
    const shortRef = dealAId.slice(0, 8).toUpperCase()

    const viewerOrganizationId = orgBId ?? orgAId
    const viewer = await createActor(kind, viewerOrganizationId, [
      'agent_orchestrator.proposals.view',
      'agent_orchestrator.agents.view',
      'agent_orchestrator.trace.view',
      // The deal reference is part of the run input, and this viewer did not start the run.
      'agent_orchestrator.trace.view_content',
      ...(kind === 'denied' ? [] : ['customers.deals.view']),
    ])

    const now = new Date()
    const [runId] = await insertAgentRunFixtures([
      {
        tenantId,
        organizationId: viewerOrganizationId,
        agentId: AGENT_ID,
        input: { dealId: dealAId, region: kind === 'cross-org' ? 'APAC' : 'EMEA' },
        createdAt: now,
      },
    ])
    const [proposalId] = await insertAgentProposalFixtures([
      {
        tenantId,
        organizationId: viewerOrganizationId,
        agentId: AGENT_ID,
        runId,
        disposition: 'pending',
        createdAt: now,
      },
    ])

    await exercise({ viewer, dealAId, secretDealTitle, shortRef, proposalId })
  } finally {
    const cleanupErrors: unknown[] = []
    const cleanup = async (operation: () => Promise<unknown>) => {
      try {
        await operation()
      } catch (error) {
        cleanupErrors.push(error)
      }
    }
    const deleteFixture = async (path: string, token: string, data?: unknown) => {
      const response = await apiRequest(request, 'DELETE', path, { token, data })
      expect(response.ok(), `Fixture cleanup failed: ${path}`).toBeTruthy()
    }
    if (orgAId) await cleanup(() => deleteAgentOrchestratorRowsForOrganization(orgAId))
    if (orgBId) await cleanup(() => deleteAgentOrchestratorRowsForOrganization(orgBId))
    if (dealAId && orgADealAdminToken) {
      const dealId = dealAId
      const token = orgADealAdminToken
      await cleanup(() => deleteFixture(`/api/customers/deals?id=${encodeURIComponent(dealId)}`, token))
    }
    for (const userId of userIds) {
      await cleanup(() => deleteFixture(`/api/auth/users?id=${encodeURIComponent(userId)}`, superadminToken))
    }
    for (const roleId of roleIds) {
      await cleanup(() => deleteFixture(`/api/auth/roles?id=${encodeURIComponent(roleId)}`, superadminToken))
    }
    for (const organizationId of [orgAId, orgBId]) {
      if (organizationId) {
        await cleanup(() => deleteFixture('/api/directory/organizations', superadminToken, { id: organizationId }))
      }
    }
    if (cleanupErrors.length) throw new AggregateError(cleanupErrors, '[internal] Proposal fixture cleanup failed')
  }
}

test.describe('TC-AGENT-12059: proposal facts deal lookup enforces CRM permissions and organization scope', () => {
  test('same-org viewer with deals.view sees title and full tooltip in inbox and Polish mobile detail', async ({ browser, request }, testInfo) => {
    await withProposalFixture(request, 'allowed', async ({ viewer, dealAId, secretDealTitle, proposalId }) => {
      const allowedApi = await apiRequest(
        request,
        'GET',
        `/api/customers/deals?ids=${encodeURIComponent(dealAId)}&pageSize=1`,
        { token: viewer.token },
      )
      const allowedBody = await readJsonSafe<{ items?: Array<{ id?: string; title?: string }> }>(allowedApi)
      expect(allowedApi.status()).toBe(200)
      expect(allowedBody?.items).toEqual([expect.objectContaining({ id: dealAId, title: secretDealTitle })])

      await withLoggedInPage(browser, viewer.email, FIXTURE_PASSWORD, async (page) => {
        await page.goto('/backend/caseload', { waitUntil: 'domcontentloaded' })
        const inboxDeal = page.getByText(secretDealTitle, { exact: true })
        await expect(inboxDeal).toBeVisible({ timeout: 15_000 })
        await expect(inboxDeal).toHaveAttribute('title', `${secretDealTitle} (${dealAId})`)
        await testInfo.attach('caseload-inbox-allowed', { body: await page.screenshot({ fullPage: true }), contentType: 'image/png' })

        await page.goto(`/backend/caseload/${encodeURIComponent(proposalId)}`, { waitUntil: 'domcontentloaded' })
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
    })
  })

  test('same-org viewer without deals.view receives 403 and sees only the short ref', async ({ browser, request }, testInfo) => {
    await withProposalFixture(request, 'denied', async ({ viewer, dealAId, secretDealTitle, shortRef, proposalId }) => {
      const deniedApi = await apiRequest(
        request,
        'GET',
        `/api/customers/deals?ids=${encodeURIComponent(dealAId)}&pageSize=1`,
        { token: viewer.token },
      )
      expect(deniedApi.status()).toBe(403)
      expect(await deniedApi.text()).not.toContain(secretDealTitle)

      await withLoggedInPage(browser, viewer.email, FIXTURE_PASSWORD, async (page) => {
        const lookupPromise = page.waitForResponse(
          (res) => res.url().includes('/api/customers/deals') && res.status() === 403,
          { timeout: 15_000 },
        )
        await page.goto(`/backend/caseload/${encodeURIComponent(proposalId)}`, { waitUntil: 'domcontentloaded' })
        await lookupPromise
        const fallbackRef = page.getByText(shortRef, { exact: true })
        await expect(fallbackRef).toBeVisible({ timeout: 10_000 })
        await expect(fallbackRef).toHaveAttribute('title', dealAId)
        await expect(page.getByText(secretDealTitle)).toHaveCount(0)
        await testInfo.attach('proposal-detail-denied', { body: await page.screenshot({ fullPage: true }), contentType: 'image/png' })
      })
    })
  })

  test('cross-org viewer with deals.view receives no deal and sees only the short ref', async ({ browser, request }, testInfo) => {
    await withProposalFixture(request, 'cross-org', async ({ viewer, dealAId, secretDealTitle, shortRef, proposalId }) => {
      const crossOrgApi = await apiRequest(
        request,
        'GET',
        `/api/customers/deals?ids=${encodeURIComponent(dealAId)}&pageSize=1`,
        { token: viewer.token },
      )
      const crossOrgBody = await readJsonSafe<{ items?: unknown[] }>(crossOrgApi)
      expect(crossOrgApi.status()).toBe(200)
      expect(crossOrgBody?.items ?? []).toHaveLength(0)

      await withLoggedInPage(browser, viewer.email, FIXTURE_PASSWORD, async (page) => {
        const lookupPromise = page.waitForResponse(
          (res) => res.url().includes('/api/customers/deals') && res.status() === 200,
          { timeout: 15_000 },
        )
        await page.goto(`/backend/caseload/${encodeURIComponent(proposalId)}`, { waitUntil: 'domcontentloaded' })
        await lookupPromise
        const fallbackRef = page.getByText(shortRef, { exact: true })
        await expect(fallbackRef).toBeVisible({ timeout: 10_000 })
        await expect(fallbackRef).toHaveAttribute('title', dealAId)
        await expect(page.getByText(secretDealTitle)).toHaveCount(0)
        await testInfo.attach('proposal-detail-wrong-org', { body: await page.screenshot({ fullPage: true }), contentType: 'image/png' })
      })
    })
  })
})
