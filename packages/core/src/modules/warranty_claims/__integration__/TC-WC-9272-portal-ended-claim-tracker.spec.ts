import { expect, test, type APIRequestContext, type BrowserContext, type Page } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  createCustomerCompanyFixture,
  createCustomerRoleFixture,
  createCustomerUserFixture,
  deleteCustomerCompanyFixture,
  deleteCustomerRoleFixture,
  deleteCustomerUserFixture,
  portalLogin,
  type PortalSession,
} from '@open-mercato/core/helpers/integration/customerAccountsFixtures'
import {
  cancelThenDeleteClaimIfPossible,
  createClaimFixture,
  readClaim,
  readWarrantyClaimSettings,
  restoreWarrantyClaimSettings,
  saveWarrantyClaimSettings,
  submitClaim,
  transitionClaim,
  uniqueLabel,
  type WarrantyClaimSettingsResult,
} from './helpers'

type PortalEvents = {
  items: Array<{ kind: string; payload: { from?: string; to?: string } | null; createdAt: string | null }>
}

const STEP_TIMEOUT = 15_000

test.describe('TC-WC-9272: portal tracker of a rejected or cancelled claim shows that the process ended', () => {
  test.describe.configure({ timeout: 120_000 })

  let staff: APIRequestContext
  let adminToken: string | null = null
  let settingsBefore: WarrantyClaimSettingsResult | null = null
  let roleId: string | null = null
  let companyId: string | null = null
  let userId: string | null = null
  let session: PortalSession | null = null
  let orgSlug: string | null = null
  let rejectedClaimId: string | null = null
  let cancelledClaimId: string | null = null
  const claimIds: string[] = []
  const stamp = uniqueLabel('wc-9272')
  const staffNote = `Packaging shows drop damage ${stamp}`

  async function createSubmittedClaim(label: string, resolutionSummary?: string): Promise<string> {
    const claim = await createClaimFixture(staff, adminToken!, {
      claimType: 'warranty',
      customerId: companyId,
      reasonCode: `intake-${stamp}`,
      ...(resolutionSummary ? { resolutionSummary } : {}),
      lines: [{ lineNo: 1, sku: `${stamp}-${label}`, productName: `QA ${label} part ${stamp}`, qtyClaimed: 1 }],
    })
    const claimId = claim.id
    expect(claimId).toBeTruthy()
    claimIds.push(claimId!)
    expect((await submitClaim(staff, adminToken!, claimId!, claim.updatedAt)).status()).toBe(200)
    return claimId!
  }

  async function moveClaim(claimId: string, toStatus: string, rejectionReasonCode?: string): Promise<void> {
    const claim = await readClaim(staff, adminToken!, claimId)
    const response = await transitionClaim(
      staff,
      adminToken!,
      { id: claimId, toStatus, ...(rejectionReasonCode ? { rejectionReasonCode } : {}) },
      claim.updatedAt,
    )
    expect(response.status(), `claim should move to ${toStatus}`).toBe(200)
  }

  async function openPortalContext(browser: { newContext: (options: Record<string, unknown>) => Promise<BrowserContext> }, baseURL: string) {
    const context = await browser.newContext({ baseURL, locale: 'en-US', timezoneId: 'UTC' })
    await context.addCookies([
      { name: 'customer_auth_token', value: session!.authToken, url: baseURL, sameSite: 'Lax' },
      { name: 'customer_session_token', value: session!.sessionToken, url: baseURL, sameSite: 'Lax' },
      { name: 'locale', value: 'en', url: baseURL, sameSite: 'Lax' },
    ])
    return context
  }

  async function statusChangeDate(context: BrowserContext, claimId: string, toStatus: string): Promise<string> {
    const response = await context.request.get(`/api/warranty_claims/portal/events?claimId=${claimId}`)
    expect(response.status()).toBe(200)
    const events = (await readJsonSafe<PortalEvents>(response))?.items ?? []
    const change = events.filter((event) => event.kind === 'status_changed' && event.payload?.to === toStatus).pop()
    expect(change?.createdAt, `the timeline should hold the change to ${toStatus}`).toBeTruthy()
    return new Date(change!.createdAt!).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })
  }

  async function trackerSteps(page: Page): Promise<string[]> {
    return page.locator('[data-tracker-step]').evaluateAll((steps) =>
      steps.map((step) => `${step.getAttribute('data-tracker-step')}:${step.getAttribute('data-tracker-state')}`),
    )
  }

  test.beforeAll(async ({ playwright }, testInfo) => {
    staff = await playwright.request.newContext({ baseURL: testInfo.project.use.baseURL })
    adminToken = await getAuthToken(staff, 'admin')
    const { tenantId, organizationId } = getTokenContext(adminToken)
    settingsBefore = await readWarrantyClaimSettings(staff, adminToken)
    await saveWarrantyClaimSettings(staff, adminToken, { autoApproveEnabled: false }, settingsBefore.updatedAt)
    const organization = await apiRequest(staff, 'GET', `/api/directory/organizations?view=manage&ids=${organizationId}&tenantId=${tenantId}`, { token: adminToken })
    expect(organization.status()).toBe(200)
    orgSlug = (await readJsonSafe<{ items: Array<{ slug: string }> }>(organization))?.items[0]?.slug ?? null
    expect(orgSlug).toBeTruthy()

    roleId = (await createCustomerRoleFixture(staff, adminToken, { features: ['portal.warranty_claims.view'] })).id
    companyId = await createCustomerCompanyFixture(staff, adminToken, `QA Ended tracker ${stamp}`)
    const user = await createCustomerUserFixture(staff, adminToken, { customerEntityId: companyId, roleIds: [roleId] })
    userId = user.id
    session = await portalLogin(staff, { email: user.email, password: user.password, tenantId })

    rejectedClaimId = await createSubmittedClaim('rejected', staffNote)
    await moveClaim(rejectedClaimId, 'in_review')
    await moveClaim(rejectedClaimId, 'rejected', 'out-of-warranty')

    cancelledClaimId = await createSubmittedClaim('cancelled')
    await moveClaim(cancelledClaimId, 'cancelled')
  })

  test.afterAll(async () => {
    if (!staff) return
    try {
      if (rejectedClaimId && adminToken) {
        const claim = await readClaim(staff, adminToken, rejectedClaimId)
        if (claim.status === 'rejected') await moveClaim(rejectedClaimId, 'in_review')
      }
      for (const claimId of claimIds) {
        await cancelThenDeleteClaimIfPossible(staff, adminToken, claimId)
      }
    } finally {
      try {
        await deleteCustomerUserFixture(staff, adminToken, userId)
        await deleteCustomerRoleFixture(staff, adminToken, roleId)
        await deleteCustomerCompanyFixture(staff, adminToken, companyId)
        await restoreWarrantyClaimSettings(staff, adminToken, settingsBefore)
      } finally {
        await staff.dispose()
      }
    }
  })

  test('a rejected claim ends at the decision, also after staff close it', async ({ browser }, testInfo) => {
    const context = await openPortalContext(browser, testInfo.project.use.baseURL!)
    try {
      const rejectedOn = await statusChangeDate(context, rejectedClaimId!, 'rejected')
      const page = await context.newPage()
      await page.goto(`/${orgSlug}/portal/claims/${rejectedClaimId}`, { waitUntil: 'domcontentloaded' })

      await expect(page.getByText('This claim was rejected.', { exact: true })).toBeVisible({ timeout: 60_000 })
      await expect(page.getByText('Reason: Out of warranty', { exact: true })).toBeVisible({ timeout: STEP_TIMEOUT })
      await expect(page.getByText(staffNote, { exact: true })).toBeVisible({ timeout: STEP_TIMEOUT })

      expect(await trackerSteps(page)).toEqual(['received:complete', 'review:complete', 'decision:ended'])
      const decision = page.locator('[data-tracker-step="decision"]')
      await expect(decision).toContainText('Decision', { timeout: STEP_TIMEOUT })
      await expect(decision).toContainText(rejectedOn, { timeout: STEP_TIMEOUT })
      await expect(page.getByText('Ship items back', { exact: true })).toHaveCount(0)
      await expect(page.getByText('Now', { exact: true })).toHaveCount(0)
      await expect(page.locator('[data-claim-line-status]')).toHaveText(['Rejected'], { timeout: STEP_TIMEOUT })
      await page.screenshot({ path: testInfo.outputPath('rejected-desktop.png'), fullPage: true })

      await page.setViewportSize({ width: 390, height: 844 })
      await expect(decision).toBeVisible({ timeout: STEP_TIMEOUT })
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
      await page.screenshot({ path: testInfo.outputPath('rejected-mobile.png'), fullPage: true })
      await page.setViewportSize({ width: 1280, height: 900 })

      await moveClaim(rejectedClaimId!, 'closed')
      await page.reload({ waitUntil: 'domcontentloaded' })

      await expect(page.getByText('This claim was rejected.', { exact: true })).toBeVisible({ timeout: 60_000 })
      await expect(page.getByText('Reason: Out of warranty', { exact: true })).toBeVisible({ timeout: STEP_TIMEOUT })
      expect(await trackerSteps(page)).toEqual(['received:complete', 'review:complete', 'decision:ended'])
      await expect(decision).toContainText(rejectedOn, { timeout: STEP_TIMEOUT })
      await expect(page.getByText('Resolved', { exact: true })).toHaveCount(0)
      await page.screenshot({ path: testInfo.outputPath('rejected-then-closed-desktop.png'), fullPage: true })
    } finally {
      await context.close()
    }
  })

  test('a cancelled claim ends where it stopped', async ({ browser }, testInfo) => {
    const context = await openPortalContext(browser, testInfo.project.use.baseURL!)
    try {
      const cancelledOn = await statusChangeDate(context, cancelledClaimId!, 'cancelled')
      const page = await context.newPage()
      await page.goto(`/${orgSlug}/portal/claims/${cancelledClaimId}`, { waitUntil: 'domcontentloaded' })

      await expect(
        page.getByText('This claim was cancelled and no further action is expected.', { exact: true }),
      ).toBeVisible({ timeout: 60_000 })
      expect(await trackerSteps(page)).toEqual(['received:complete', 'cancelled:ended'])
      const cancelled = page.locator('[data-tracker-step="cancelled"]')
      await expect(cancelled).toContainText('Cancelled', { timeout: STEP_TIMEOUT })
      await expect(cancelled).toContainText(cancelledOn, { timeout: STEP_TIMEOUT })
      await expect(page.getByText('Decision', { exact: true })).toHaveCount(0)
      await expect(page.getByText('Now', { exact: true })).toHaveCount(0)
      await expect(page.locator('[data-claim-line-status]')).toHaveText(['Cancelled'], { timeout: STEP_TIMEOUT })
      await page.screenshot({ path: testInfo.outputPath('cancelled-desktop.png'), fullPage: true })
    } finally {
      await context.close()
    }
  })
})
