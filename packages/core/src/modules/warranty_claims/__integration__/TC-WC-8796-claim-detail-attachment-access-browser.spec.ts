import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext, type Locator, type Page, type Request } from '@playwright/test'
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
import { getTokenContext } from '@open-mercato/core/helpers/integration/generalFixtures'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { uploadAttachmentFixture } from '@open-mercato/core/helpers/integration/attachmentsFixtures'
import { cleanupDraftClaimWithLines, createClaimFixture, uniqueLabel } from './helpers'

const ATTACHMENT_ENTITY_ID = 'warranty_claims:warranty_claim'
const STALE_ATTACHMENT_COUNT = 2
const CURRENT_ATTACHMENT_COUNT = 1

/**
 * TC-WC-8796: real-browser coverage for the claim-detail attachment-access
 * permission/loading behavior shipped in #7949, completing the browser
 * acceptance cases required by #8796: feature-gated tab visibility per
 * distinct logged-in user, cross-organization denial, independent
 * core-vs-attachment loading under delay/403/network failures, a stale
 * attachment response never leaking across claim navigation, the
 * attachment-count effect's cancellation guard rejecting a stale response
 * after an in-place organization switch, the
 * upload/Escape-cancel-delete/confirm-delete/count-recovery flow (including
 * a keyboard-only pass), a denied upload, and an English/Polish
 * desktop/mobile locale matrix. TC-WC-038 covers denied reads at the API
 * layer. The same-instance claim-switch race (the page receiving a new
 * claim id without remounting) is not reachable through browser
 * navigation — every claim-detail navigation mounts a fresh page — so its
 * acceptance lives in the jsdom unit test
 * (__tests__/detail-attachment-access.test.tsx, "ignores a stale attachment
 * count after navigating to another claim"); this file is the
 * browser-level complement, not a duplicate of either.
 */

async function loginAsScopedUser(
  page: Page,
  email: string,
  password: string,
  tenantId: string,
  organizationId: string,
): Promise<void> {
  const form = new URLSearchParams()
  form.set('email', email)
  form.set('password', password)
  const response = await page.request.post('/api/auth/login', {
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    data: form.toString(),
  })
  expect(response.ok(), `login should succeed for ${email}: ${response.status()}`).toBeTruthy()
  const baseUrl = process.env.BASE_URL || 'http://localhost:3000'
  await page.context().addCookies([
    { name: 'om_demo_notice_ack', value: 'ack', url: baseUrl, sameSite: 'Lax' as const },
    { name: 'om_cookie_notice_ack', value: 'ack', url: baseUrl, sameSite: 'Lax' as const },
    { name: 'om_feedback_suppress', value: '1', url: baseUrl, sameSite: 'Lax' as const },
    { name: 'om_selected_tenant', value: tenantId, url: baseUrl, sameSite: 'Lax' as const },
    { name: 'om_selected_org', value: organizationId, url: baseUrl, sameSite: 'Lax' as const },
  ])
}

async function deleteFixtureAttachment(request: APIRequestContext, token: string, attachmentId: string): Promise<void> {
  const response = await apiRequest(request, 'DELETE', `/api/attachments?id=${encodeURIComponent(attachmentId)}`, { token })
  expect([200, 404], 'fixture attachment deletion should succeed or find an already deleted record').toContain(response.status())
}

type StaleAttachmentsResponseGate = {
  // Resolves once the very first attachments request after this gate was
  // armed has been captured, its (pre-mutation) response snapshot has
  // actually been fetched, and the release callback below is armed — not
  // merely scheduled. Awaiting this instead of polling a flag set at the top
  // of the route handler prevents the caller from racing ahead (e.g.
  // uploading the "fresh" attachment, or navigating away) before the stale
  // snapshot was truly taken.
  ready: Promise<void>
  // Releases the held response and resolves only once that exact response —
  // identified by the original Request object, never by URL, since a second,
  // unrelated request to the same URL can land first — has been fully
  // delivered to the page AND the page has had a genuine opportunity to
  // consume it (parse the JSON body, run the `apiCall` `.then` callback, and
  // let React commit the resulting state update). See
  // `waitForPageToSettle` below for how that opportunity is established.
  release: () => Promise<void>
}

type AttachmentsResponseInterceptor = {
  // Arms a fresh gate that intercepts the NEXT matching `/api/attachments`
  // request. Call this once per race attempt — the underlying `page.route`
  // handler below is installed exactly once per test and stays installed
  // across every navigation in the attempt loop. Toggling `page.route`/
  // `page.unroute` around a `page.goBack()` can strand the in-flight RSC
  // request issued by that navigation (Chromium's Fetch-interception domain
  // is briefly disabled while swapping handlers), which reads as an
  // unrelated navigation timeout rather than the race bug under test — see
  // `.ai/lessons/toggling-playwright-request-interception-strands-in.md`.
  arm: () => StaleAttachmentsResponseGate
  // Resolves once every `/api/attachments` GET the page has issued — other
  // than a still-held gated one — has finished or failed. Releasing a held
  // response while a newer, legitimate attachments request is still in
  // flight lets that newer response overwrite a stale count a moment after
  // it rendered, which hides a missing cancellation guard instead of
  // exposing it.
  waitForUngatedRequestsToSettle: () => Promise<void>
}

// Shared by both stale-response race tests below: installs a single
// `/api/attachments` route handler for the lifetime of the test (removed
// automatically when Playwright tears down the page) and lets the caller
// `arm()` a new gate before each navigation that should capture a stale
// response. Each armed gate intercepts only the next matching request;
// requests before arming, or after that one has already been captured and
// released, pass straight through.
async function installAttachmentsResponseInterceptor(page: Page): Promise<AttachmentsResponseInterceptor> {
  let active: {
    staleRequest: Request | null
    readyResolve: () => void
    releaseGateResolve: (() => void) | null
  } | null = null
  const inFlight = new Set<Request>()
  const isAttachmentsRead = (request: Request) =>
    request.method() === 'GET' && new URL(request.url()).pathname === '/api/attachments'
  page.on('request', (request) => { if (isAttachmentsRead(request)) inFlight.add(request) })
  page.on('requestfinished', (request) => { inFlight.delete(request) })
  page.on('requestfailed', (request) => { inFlight.delete(request) })

  await page.route('**/api/attachments?*', async (route) => {
    const armed = active
    if (armed && !armed.staleRequest) {
      armed.staleRequest = route.request()
      const staleResponse = await route.fetch()
      const released = new Promise<void>((resolve) => { armed.releaseGateResolve = resolve })
      // Only now — after the snapshot is actually fetched AND the release
      // callback above is guaranteed assigned — may the caller proceed.
      armed.readyResolve()
      await released
      await route.fulfill({ response: staleResponse })
      return
    }
    await route.continue()
  })

  const arm = (): StaleAttachmentsResponseGate => {
    let readyResolve: (() => void) | null = null
    const ready = new Promise<void>((resolve) => { readyResolve = resolve })
    const armed = { staleRequest: null as Request | null, readyResolve: () => readyResolve?.(), releaseGateResolve: null as (() => void) | null }
    active = armed

    const release = async () => {
      if (!armed.staleRequest || !armed.releaseGateResolve) {
        throw new Error('release() called before the stale request gate was ready')
      }
      const delivered = page.waitForResponse((response) => response.request() === armed.staleRequest)
      armed.releaseGateResolve()
      const response = await delivered
      // Confirms the exact held response's body has fully reached the page.
      await response.finished()
      // `response.finished()` only proves the bytes are on the wire — not
      // that the page's own JS has parsed the JSON body, run the `apiCall`
      // `.then` callback, and committed the resulting `setState`. Flushing
      // two animation frames guarantees at least one full paint cycle has
      // elapsed: the browser never runs a `requestAnimationFrame` callback
      // until every microtask queued before it (the fetch promise chain)
      // has drained, and nesting a second rAF additionally waits out
      // React's own commit/paint scheduling. This is a deterministic
      // ordering guarantee from the JS event loop, not a guessed duration.
      await page.evaluate(() => new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
      }))
    }

    return { ready, release }
  }

  const waitForUngatedRequestsToSettle = async () => {
    await expect.poll(
      () => [...inFlight].filter((request) => request !== active?.staleRequest).length,
      { message: 'every ungated /api/attachments request should settle before the held response is released' },
    ).toBe(0)
  }

  return { arm, waitForUngatedRequestsToSettle }
}

const ATTACHMENTS_TAB_COUNT_RECORDER_KEY = '__wc8796AttachmentsTabCounts'

// Records every distinct value the Attachments tab count takes from now on,
// via a MutationObserver over the whole document (the tab element itself is
// re-created when the page swaps between "Claim not found." and the claim
// view). A stale response that renders for a single commit and is then
// overwritten by a fresher one is invisible to an auto-retrying
// `toBeVisible()` check, but not to this history.
async function startAttachmentsTabCountRecorder(page: Page): Promise<void> {
  await page.evaluate((key) => {
    const host = window as unknown as Record<string, { values: string[]; observer: MutationObserver; record: () => void } | undefined>
    host[key]?.observer.disconnect()
    const values: string[] = []
    const record = () => {
      const tab = Array.from(document.querySelectorAll('[role="tab"]'))
        .find((element) => /^\s*Attachments/.test(element.textContent ?? ''))
      const count = tab?.textContent?.match(/(\d+)\s*$/)?.[1]
      if (count !== undefined && values[values.length - 1] !== count) values.push(count)
    }
    const observer = new MutationObserver(record)
    observer.observe(document.body, { subtree: true, childList: true, characterData: true })
    host[key] = { values, observer, record }
    record()
  }, ATTACHMENTS_TAB_COUNT_RECORDER_KEY)
}

async function readAttachmentsTabCountHistory(page: Page): Promise<string[]> {
  return page.evaluate((key) => {
    const host = window as unknown as Record<string, { values: string[]; observer: MutationObserver; record: () => void } | undefined>
    const recorder = host[key]
    recorder?.record()
    return recorder ? [...recorder.values] : []
  }, ATTACHMENTS_TAB_COUNT_RECORDER_KEY)
}

// After `gate.release()`, the double-rAF flush already guarantees the page
// has had its one real opportunity to apply the stale response. This keeps
// sampling the forbidden (stale) count for a bounded extra window so that
// any slower-than-expected consumer (a delayed microtask hop, a slow CI
// runner) is still caught by a failing assertion instead of a check that
// simply ran too early to observe it.
async function assertStaleCountNeverAppears(
  scope: Locator,
  staleCount: string,
  attemptLabel: string,
): Promise<void> {
  for (let sample = 0; sample < 5; sample += 1) {
    await expect(
      scope.getByText(staleCount),
      `${attemptLabel}: the stale response must never apply its count, including after a delayed consumer`,
    ).toHaveCount(0)
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

test.describe('TC-WC-8796: claim detail attachment access in the browser', () => {
  const stamp = uniqueLabel('wc-8796')
  const viewer = { email: `${stamp}-viewer@test.invalid`, password: `Valid1!${randomUUID()}` }
  const reader = { email: `${stamp}-reader@test.invalid`, password: `Valid1!${randomUUID()}` }
  const wildcard = { email: `${stamp}-wildcard@test.invalid`, password: `Valid1!${randomUUID()}` }
  const manager = { email: `${stamp}-manager@test.invalid`, password: `Valid1!${randomUUID()}` }
  const outsider = { email: `${stamp}-outsider@test.invalid`, password: `Valid1!${randomUUID()}` }
  const crossOrgReader = { email: `${stamp}-crossorg@test.invalid`, password: `Valid1!${randomUUID()}` }

  let adminToken: string
  let tenantId: string
  let organizationId: string
  let claimId: string | null = null
  let claimNumber: string
  let claimId2: string | null = null
  let claimNumber2: string
  let otherOrgId: string | null = null
  let otherOrgName: string
  let viewerRoleId: string | null = null
  let readerRoleId: string | null = null
  let wildcardRoleId: string | null = null
  let managerRoleId: string | null = null
  let outsiderRoleId: string | null = null
  let crossOrgReaderRoleId: string | null = null
  const userIds: string[] = []

  // Dedicated fixtures for the stale-response race tests: each carries a
  // distinct, non-zero, pre-seeded attachment count so a stale response
  // actually produces an observably wrong number instead of 0-looks-like-0.
  let staleAttachmentsClaimId: string | null = null
  let staleAttachmentsClaimNumber: string
  let currentAttachmentsClaimId: string | null = null
  let currentAttachmentsClaimNumber: string
  const staleAttachmentIds: string[] = []
  const currentAttachmentIds: string[] = []
  const uiAttachmentIds = new Set<string>()

  test.beforeAll(async ({ request }) => {
    adminToken = await getAuthToken(request, 'admin')
    const scope = getTokenContext(adminToken)
    tenantId = scope.tenantId
    organizationId = scope.organizationId

    const claim = await createClaimFixture(request, adminToken, {
      claimType: 'warranty',
      customerName: `QA Browser Attachment Access ${stamp}`,
      reasonCode: 'defective',
      currencyCode: 'USD',
      lines: [{ lineNo: 1, productName: `QA Browser Part ${stamp}`, qtyClaimed: 1 }],
    })
    claimId = claim.id!
    expect(claim.claimNumber, 'fixture claim should have a claim number').toBeTruthy()
    claimNumber = claim.claimNumber!

    const claim2 = await createClaimFixture(request, adminToken, {
      claimType: 'warranty',
      customerName: `QA Browser Attachment Access ${stamp} Second`,
      reasonCode: 'defective',
      currencyCode: 'USD',
      lines: [{ lineNo: 1, productName: `QA Browser Part ${stamp} Second`, qtyClaimed: 1 }],
    })
    claimId2 = claim2.id!
    expect(claim2.claimNumber, 'second fixture claim should have a claim number').toBeTruthy()
    claimNumber2 = claim2.claimNumber!

    viewerRoleId = await createRoleFixture(request, adminToken, { tenantId, name: `WC8796 Viewer ${stamp}` })
    await setRoleAclFeatures(request, adminToken, {
      roleId: viewerRoleId,
      features: ['warranty_claims.claim.view'],
      organizations: [organizationId],
    })
    userIds.push(await createUserFixture(request, adminToken, {
      email: viewer.email, password: viewer.password, organizationId, roles: [viewerRoleId], name: 'WC8796 Viewer',
    }))

    readerRoleId = await createRoleFixture(request, adminToken, { tenantId, name: `WC8796 Reader ${stamp}` })
    await setRoleAclFeatures(request, adminToken, {
      roleId: readerRoleId,
      features: ['warranty_claims.claim.view', 'attachments.view'],
      organizations: [organizationId],
    })
    userIds.push(await createUserFixture(request, adminToken, {
      email: reader.email, password: reader.password, organizationId, roles: [readerRoleId], name: 'WC8796 Reader',
    }))

    wildcardRoleId = await createRoleFixture(request, adminToken, { tenantId, name: `WC8796 Wildcard ${stamp}` })
    await setRoleAclFeatures(request, adminToken, {
      roleId: wildcardRoleId,
      features: ['warranty_claims.claim.view', 'attachments.*'],
      organizations: [organizationId],
    })
    userIds.push(await createUserFixture(request, adminToken, {
      email: wildcard.email, password: wildcard.password, organizationId, roles: [wildcardRoleId], name: 'WC8796 Wildcard',
    }))

    managerRoleId = await createRoleFixture(request, adminToken, { tenantId, name: `WC8796 Manager ${stamp}` })
    await setRoleAclFeatures(request, adminToken, {
      roleId: managerRoleId,
      features: ['warranty_claims.claim.view', 'warranty_claims.claim.manage', 'attachments.view', 'attachments.manage'],
      organizations: [organizationId],
    })
    userIds.push(await createUserFixture(request, adminToken, {
      email: manager.email, password: manager.password, organizationId, roles: [managerRoleId], name: 'WC8796 Manager',
    }))

    otherOrgName = `WC8796 Other Org ${stamp}`
    otherOrgId = await createOrganizationFixture(request, adminToken, { name: otherOrgName, tenantId })
    outsiderRoleId = await createRoleFixture(request, adminToken, { tenantId, name: `WC8796 Outsider ${stamp}` })
    await setRoleAclFeatures(request, adminToken, {
      roleId: outsiderRoleId,
      features: ['warranty_claims.claim.view', 'attachments.view'],
      organizations: [otherOrgId],
    })
    userIds.push(await createUserFixture(request, adminToken, {
      email: outsider.email, password: outsider.password, organizationId: otherOrgId, roles: [outsiderRoleId], name: 'WC8796 Outsider',
    }))

    // Visible in BOTH organizations — lets the organization-switcher race test
    // move the same user's selected org away from the claim's own org without
    // a full page reload (a single-org user would never see otherOrgId listed).
    crossOrgReaderRoleId = await createRoleFixture(request, adminToken, { tenantId, name: `WC8796 CrossOrg ${stamp}` })
    await setRoleAclFeatures(request, adminToken, {
      roleId: crossOrgReaderRoleId,
      features: ['warranty_claims.claim.view', 'attachments.view'],
      organizations: [organizationId, otherOrgId],
    })
    userIds.push(await createUserFixture(request, adminToken, {
      email: crossOrgReader.email, password: crossOrgReader.password, organizationId, roles: [crossOrgReaderRoleId], name: 'WC8796 CrossOrg',
    }))

    const staleClaim = await createClaimFixture(request, adminToken, {
      claimType: 'warranty',
      customerName: `QA Browser Stale Race ${stamp}`,
      reasonCode: 'defective',
      currencyCode: 'USD',
      lines: [{ lineNo: 1, productName: `QA Browser Stale Race Part ${stamp}`, qtyClaimed: 1 }],
    })
    staleAttachmentsClaimId = staleClaim.id!
    expect(staleClaim.claimNumber, 'stale-race fixture claim should have a claim number').toBeTruthy()
    staleAttachmentsClaimNumber = staleClaim.claimNumber!
    for (let i = 0; i < STALE_ATTACHMENT_COUNT; i += 1) {
      const uploaded = await uploadAttachmentFixture(request, adminToken, {
        entityId: ATTACHMENT_ENTITY_ID,
        recordId: staleAttachmentsClaimId,
        fileName: `wc-8796-stale-${i}-${stamp}.txt`,
        mimeType: 'text/plain',
        buffer: Buffer.from(`stale race attachment ${i} ${stamp}`),
      })
      staleAttachmentIds.push(uploaded.id)
    }

    const currentClaim = await createClaimFixture(request, adminToken, {
      claimType: 'warranty',
      customerName: `QA Browser Current Race ${stamp}`,
      reasonCode: 'defective',
      currencyCode: 'USD',
      lines: [{ lineNo: 1, productName: `QA Browser Current Race Part ${stamp}`, qtyClaimed: 1 }],
    })
    currentAttachmentsClaimId = currentClaim.id!
    expect(currentClaim.claimNumber, 'current-race fixture claim should have a claim number').toBeTruthy()
    currentAttachmentsClaimNumber = currentClaim.claimNumber!
    for (let i = 0; i < CURRENT_ATTACHMENT_COUNT; i += 1) {
      const uploaded = await uploadAttachmentFixture(request, adminToken, {
        entityId: ATTACHMENT_ENTITY_ID,
        recordId: currentAttachmentsClaimId,
        fileName: `wc-8796-current-${i}-${stamp}.txt`,
        mimeType: 'text/plain',
        buffer: Buffer.from(`current race attachment ${i} ${stamp}`),
      })
      currentAttachmentIds.push(uploaded.id)
    }
  })

  test.afterAll(async ({ request }) => {
    const attachmentCleanup = await Promise.allSettled(
      [...staleAttachmentIds, ...currentAttachmentIds, ...uiAttachmentIds]
        .map((attachmentId) => deleteFixtureAttachment(request, adminToken, attachmentId)),
    )
    for (const userId of userIds) {
      await deleteUserIfExists(request, adminToken, userId)
    }
    await deleteRoleIfExists(request, adminToken, viewerRoleId)
    await deleteRoleIfExists(request, adminToken, readerRoleId)
    await deleteRoleIfExists(request, adminToken, wildcardRoleId)
    await deleteRoleIfExists(request, adminToken, managerRoleId)
    await deleteRoleIfExists(request, adminToken, outsiderRoleId)
    await deleteRoleIfExists(request, adminToken, crossOrgReaderRoleId)
    await cleanupDraftClaimWithLines(request, adminToken, staleAttachmentsClaimId)
    await cleanupDraftClaimWithLines(request, adminToken, currentAttachmentsClaimId)
    await deleteOrganizationIfExists(request, adminToken, otherOrgId)
    await cleanupDraftClaimWithLines(request, adminToken, claimId)
    await cleanupDraftClaimWithLines(request, adminToken, claimId2)
    expect(attachmentCleanup.filter((result) => result.status === 'rejected'), 'all owned attachment cleanup attempts should succeed').toEqual([])
  })

  test('a claim-only viewer sees core details and never requests attachments', async ({ page }) => {
    await loginAsScopedUser(page, viewer.email, viewer.password, tenantId, organizationId)
    const attachmentRequests: string[] = []
    page.on('request', (req) => {
      if (new URL(req.url()).pathname === '/api/attachments') attachmentRequests.push(req.url())
    })

    await page.goto(`/backend/warranty_claims/${claimId}`)
    await expect(page.getByText(claimNumber, { exact: true })).toBeVisible()
    await expect(page.getByRole('tab', { name: /^Lines/ })).toBeVisible()
    await expect(page.getByRole('tab', { name: /^Timeline/ })).toBeVisible()
    await expect(page.getByRole('tab', { name: /^Attachments/ })).toHaveCount(0)
    expect(attachmentRequests, 'a claim-only viewer must never trigger an attachments request').toHaveLength(0)
  })

  test('an explicit attachments.view reader sees the Attachments tab', async ({ page }) => {
    await loginAsScopedUser(page, reader.email, reader.password, tenantId, organizationId)
    await page.goto(`/backend/warranty_claims/${claimId}`)
    await expect(page.getByText(claimNumber, { exact: true })).toBeVisible()
    await expect(page.getByRole('tab', { name: /^Attachments/ })).toBeVisible()
  })

  test('a wildcard attachments.* reader sees the Attachments tab', async ({ page }) => {
    await loginAsScopedUser(page, wildcard.email, wildcard.password, tenantId, organizationId)
    await page.goto(`/backend/warranty_claims/${claimId}`)
    await expect(page.getByText(claimNumber, { exact: true })).toBeVisible()
    await expect(page.getByRole('tab', { name: /^Attachments/ })).toBeVisible()
  })

  test('a user from another organization cannot reach the claim', async ({ page }) => {
    await loginAsScopedUser(page, outsider.email, outsider.password, tenantId, otherOrgId!)
    await page.goto(`/backend/warranty_claims/${claimId}`)
    await expect(page.getByText(claimNumber, { exact: true })).toHaveCount(0)
    await expect(page.getByText('Claim not found.')).toBeVisible()
  })

  test('core claim details render while the optional attachment count is still pending', async ({ page }) => {
    await loginAsScopedUser(page, reader.email, reader.password, tenantId, organizationId)
    const releaseGate: { resolve: (() => void) | null } = { resolve: null }
    let firstRequestCaptured = false
    await page.route('**/api/attachments?*', async (route) => {
      if (!firstRequestCaptured) {
        firstRequestCaptured = true
        await new Promise<void>((resolve) => { releaseGate.resolve = resolve })
      }
      await route.continue()
    })
    const attachmentsResponse = page.waitForResponse((response) =>
      new URL(response.url()).pathname === '/api/attachments',
    )

    await page.goto(`/backend/warranty_claims/${claimId}`)
    await expect(page.getByText(claimNumber, { exact: true })).toBeVisible()
    await expect(page.getByRole('tab', { name: /^Lines/ })).toBeVisible()
    const attachmentsTab = page.getByRole('tab', { name: /^Attachments/ })
    await expect(attachmentsTab).toBeVisible()
    await expect(attachmentsTab.getByText('0')).toBeVisible()

    releaseGate.resolve?.()
    await attachmentsResponse
    await page.unroute('**/api/attachments?*')
  })

  test('upload, Escape-cancel delete, confirmed delete and count recovery', async ({ page, request }) => {
    await loginAsScopedUser(page, manager.email, manager.password, tenantId, organizationId)
    await page.goto(`/backend/warranty_claims/${claimId}`)
    const attachmentsTab = page.getByRole('tab', { name: /^Attachments/ })
    await attachmentsTab.click()

    const fileName = `wc-8796-${randomUUID().slice(0, 8)}.txt`
    let uploadedAttachmentId: string | null = null
    try {
      const uploadResponse = page.waitForResponse((response) =>
        response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/attachments' && response.ok(),
      )
      await page.locator('input[type=file]').first().setInputFiles({
        name: fileName,
        mimeType: 'text/plain',
        buffer: Buffer.from('qa browser attachment content'),
      })
      const uploaded = await uploadResponse
      const uploadedBody = await readJsonSafe<{ item?: { id?: string } }>(await uploaded.text())
      uploadedAttachmentId = typeof uploadedBody?.item?.id === 'string' ? uploadedBody.item.id : null
      expect(uploadedAttachmentId, 'UI upload should return an attachment ID for independent teardown').toBeTruthy()
      if (uploadedAttachmentId) uiAttachmentIds.add(uploadedAttachmentId)
      await expect(page.getByRole('link', { name: fileName })).toBeVisible()
      await expect(attachmentsTab.getByText('1')).toBeVisible()

      const deleteButton = page.getByRole('button', { name: `Delete ${fileName}` })
      await deleteButton.click()
      const confirmDialog = page.getByRole('alertdialog')
      await expect(confirmDialog).toBeVisible()
      await page.keyboard.press('Escape')
      await expect(confirmDialog).toHaveCount(0)
      await expect(page.getByRole('link', { name: fileName }), 'Escape must cancel the delete, keeping the file').toBeVisible()
      await expect(attachmentsTab.getByText('1')).toBeVisible()

      await deleteButton.click()
      await expect(page.getByRole('alertdialog')).toBeVisible()
      const deleteResponse = page.waitForResponse((response) =>
        response.request().method() === 'DELETE' && new URL(response.url()).pathname === '/api/attachments' && response.ok(),
      )
      await page.getByRole('button', { name: 'Delete', exact: true }).click()
      await deleteResponse
      uploadedAttachmentId = null
      await expect(page.getByRole('link', { name: fileName })).toHaveCount(0)
      await expect(attachmentsTab.getByText('0')).toBeVisible()
    } finally {
      // A failed assertion anywhere above (count check, dialog state, etc.)
      // would otherwise skip the UI-driven DELETE and leave the upload
      // behind in a reused environment — clean it up idempotently here too.
      if (uploadedAttachmentId) {
        await deleteFixtureAttachment(request, adminToken, uploadedAttachmentId)
      }
    }
  })

  test('denies an upload for a user who only has attachments.view', async ({ page }) => {
    await loginAsScopedUser(page, reader.email, reader.password, tenantId, organizationId)
    await page.goto(`/backend/warranty_claims/${claimId}`)
    await expect(page.getByRole('tab', { name: /^Attachments/ })).toBeVisible()

    // page.request (Playwright's out-of-page APIRequestContext) does not
    // reliably carry this app's cookie-based session for mutating requests —
    // drive the POST through the page's own fetch() instead, matching how
    // the app itself calls /api/attachments.
    const status = await page.evaluate(async ({ entityId, recordId, fileName }) => {
      const formData = new FormData()
      formData.append('entityId', entityId)
      formData.append('recordId', recordId)
      formData.append('file', new File(['should never be stored'], fileName, { type: 'text/plain' }))
      const response = await fetch('/api/attachments', {
        method: 'POST',
        headers: { 'x-om-forbidden-redirect': '0' },
        body: formData,
      })
      return response.status
    }, {
      entityId: 'warranty_claims:warranty_claim',
      recordId: claimId!,
      fileName: `wc-8796-denied-${randomUUID().slice(0, 8)}.txt`,
    })
    expect(status, 'a reader without attachments.manage must not be able to upload').toBe(403)
  })

  test('core claim details remain usable when the attachment request is forbidden', async ({ page }) => {
    await loginAsScopedUser(page, reader.email, reader.password, tenantId, organizationId)
    await page.route('**/api/attachments?*', async (route) => {
      await route.fulfill({
        status: 403,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Forbidden', requiredFeatures: ['attachments.view'] }),
      })
    })

    await page.goto(`/backend/warranty_claims/${claimId}`)
    await expect(page.getByText(claimNumber, { exact: true })).toBeVisible()
    await expect(page.getByRole('tab', { name: /^Lines/ })).toBeVisible()
    const attachmentsTab = page.getByRole('tab', { name: /^Attachments/ })
    await expect(attachmentsTab).toBeVisible()
    await expect(attachmentsTab.getByText('0')).toBeVisible()

    await page.unroute('**/api/attachments?*')
  })

  test('core claim details remain usable when the attachment request fails over the network', async ({ page }) => {
    await loginAsScopedUser(page, reader.email, reader.password, tenantId, organizationId)
    await page.route('**/api/attachments?*', async (route) => {
      await route.abort('failed')
    })

    await page.goto(`/backend/warranty_claims/${claimId}`)
    await expect(page.getByText(claimNumber, { exact: true })).toBeVisible()
    await expect(page.getByRole('tab', { name: /^Lines/ })).toBeVisible()
    const attachmentsTab = page.getByRole('tab', { name: /^Attachments/ })
    await expect(attachmentsTab).toBeVisible()
    await expect(attachmentsTab.getByText('0')).toBeVisible()

    await page.unroute('**/api/attachments?*')
  })

  test('renders the Attachments tab with the localized label across desktop and mobile viewports', async ({ page, context, baseURL }) => {
    await loginAsScopedUser(page, reader.email, reader.password, tenantId, organizationId)
    const baseUrl = baseURL || process.env.BASE_URL || 'http://localhost:3000'
    const viewports = [
      { name: 'desktop', size: { width: 1280, height: 800 } },
      { name: 'mobile', size: { width: 390, height: 844 } },
    ]
    const locales: Array<{ code: string; label: string }> = [
      { code: 'en', label: 'Attachments' },
      { code: 'pl', label: 'Załączniki' },
    ]

    for (const viewport of viewports) {
      await page.setViewportSize(viewport.size)
      for (const locale of locales) {
        await context.addCookies([{ name: 'locale', value: locale.code, url: baseUrl, sameSite: 'Lax' as const }])
        await page.goto(`/backend/warranty_claims/${claimId}`)
        await expect(page.getByText(claimNumber, { exact: true })).toBeVisible()
        await expect(
          page.getByRole('tab', { name: new RegExp(`^${locale.label}`) }),
          `${viewport.name}/${locale.code}: the Attachments tab should render the localized label`,
        ).toBeVisible()
      }
    }
  })

  test('supports keyboard-only navigation to the Attachments tab and keyboard-only delete confirmation', async ({ page, request }) => {
    await loginAsScopedUser(page, manager.email, manager.password, tenantId, organizationId)
    await page.goto(`/backend/warranty_claims/${claimId}`)

    // Reach the Attachments tab via arrow-key roving-tabindex navigation only
    // (Lines -> Timeline -> Attachments); the TabsList keydown handler both
    // focuses and activates the target tab, so no .click() is ever used here.
    const linesTab = page.getByRole('tab', { name: /^Lines/ })
    await linesTab.focus()
    await page.keyboard.press('ArrowRight')
    await page.keyboard.press('ArrowRight')
    const attachmentsTab = page.getByRole('tab', { name: /^Attachments/ })
    await expect(attachmentsTab).toHaveAttribute('aria-selected', 'true')

    const fileName = `wc-8796-kbd-${randomUUID().slice(0, 8)}.txt`
    let uploadedAttachmentId: string | null = null
    try {
      const uploadResponse = page.waitForResponse((response) =>
        response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/attachments' && response.ok(),
      )
      await page.locator('input[type=file]').first().setInputFiles({
        name: fileName,
        mimeType: 'text/plain',
        buffer: Buffer.from('qa browser keyboard-only attachment content'),
      })
      const uploaded = await uploadResponse
      const uploadedBody = await readJsonSafe<{ item?: { id?: string } }>(await uploaded.text())
      uploadedAttachmentId = typeof uploadedBody?.item?.id === 'string' ? uploadedBody.item.id : null
      expect(uploadedAttachmentId, 'UI upload should return an attachment ID for independent teardown').toBeTruthy()
      if (uploadedAttachmentId) uiAttachmentIds.add(uploadedAttachmentId)
      await expect(page.getByRole('link', { name: fileName })).toBeVisible()

      const deleteButton = page.getByRole('button', { name: `Delete ${fileName}` })
      await deleteButton.focus()
      await page.keyboard.press('Enter')
      const confirmDialog = page.getByRole('alertdialog')
      await expect(confirmDialog).toBeVisible()
      // The dialog auto-focuses Cancel; Tab moves to the destructive Delete
      // button next in DOM order, then Enter confirms — no .click() anywhere
      // in this confirmation sequence.
      await expect(confirmDialog.getByRole('button', { name: 'Cancel', exact: true })).toBeFocused()
      await page.keyboard.press('Tab')
      await expect(confirmDialog.getByRole('button', { name: 'Delete', exact: true })).toBeFocused()
      const deleteResponse = page.waitForResponse((response) =>
        response.request().method() === 'DELETE' && new URL(response.url()).pathname === '/api/attachments' && response.ok(),
      )
      await page.keyboard.press('Enter')
      await deleteResponse
      uploadedAttachmentId = null
      await expect(page.getByRole('link', { name: fileName })).toHaveCount(0)
    } finally {
      if (uploadedAttachmentId) {
        await deleteFixtureAttachment(request, adminToken, uploadedAttachmentId)
      }
    }
  })

  for (let attempt = 0; attempt < 10; attempt += 1) {
    test(`never leaks a held attachment response into another claim across list navigation (attempt ${attempt + 1}/10)`, async ({ page }) => {
      // Scope note: going back to the list and opening the other claim unmounts
      // the first claim's detail page, so its held response resolves into an
      // unmounted component. This guards the browser-level outcome — no
      // cross-claim count leak through real navigation, history and route
      // caching — but it does NOT exercise the attachment-count effect's
      // `cancelled` guard: removing that guard leaves this test green. The
      // guard's same-instance claim-switch case is covered by the jsdom unit
      // test, and its in-place browser case by the organization-switch test
      // below.
      await loginAsScopedUser(page, reader.email, reader.password, tenantId, organizationId)
      await page.goto(`/backend/warranty_claims?search=${encodeURIComponent(stamp)}`)
      const rowFor = (number: string) => page.getByRole('row').filter({ hasText: number })
      await expect(rowFor(staleAttachmentsClaimNumber)).toBeVisible()
      await expect(rowFor(currentAttachmentsClaimNumber)).toBeVisible()

      const interceptor = await installAttachmentsResponseInterceptor(page)

      const gate = interceptor.arm()

      await rowFor(staleAttachmentsClaimNumber).click()
      await expect(page.getByText(staleAttachmentsClaimNumber, { exact: true })).toBeVisible()
      const staleAttachmentsTab = page.getByRole('tab', { name: /^Attachments/ })
      await expect(staleAttachmentsTab).toBeVisible()

      // Wait for the stale claim's attachments request to be captured (in
      // flight, gated) before navigating away — otherwise the rest of this
      // attempt would race ahead of the very request it must keep pending.
      await gate.ready

      // Navigate away to the second claim WITHOUT releasing the gate yet, so
      // the first claim's attachments fetch is still in flight when its
      // component context has already moved on to the second claim.
      await page.goBack()
      await expect(rowFor(currentAttachmentsClaimNumber)).toBeVisible()
      await rowFor(currentAttachmentsClaimNumber).click()
      await expect(page.getByText(currentAttachmentsClaimNumber, { exact: true })).toBeVisible()
      const currentAttachmentsTab = page.getByRole('tab', { name: /^Attachments/ })
      await expect(currentAttachmentsTab).toBeVisible()
      await expect(
        currentAttachmentsTab.getByText(String(CURRENT_ATTACHMENT_COUNT)),
        `attempt ${attempt + 1}: the current claim's own attachment count should load`,
      ).toBeVisible()

      // Releases the held stale response. `gate.release()` waits until that
      // exact response — matched by its original Request object, never by
      // URL — has fully reached the page, AND flushes a double animation
      // frame so the page has had its real opportunity to parse the JSON
      // body, run the `apiCall` `.then` callback, and commit the resulting
      // `setState` before the assertions below run.
      await gate.release()

      await expect(
        currentAttachmentsTab.getByText(String(CURRENT_ATTACHMENT_COUNT)),
        `attempt ${attempt + 1}: the first claim's stale attachment response must not leak into the second claim's count`,
      ).toBeVisible()
      // Keeps sampling for a bounded extra window so a slower-than-expected
      // consumer is still caught by a failing assertion rather than a check
      // that ran too early to observe it.
      await assertStaleCountNeverAppears(
        currentAttachmentsTab,
        String(STALE_ATTACHMENT_COUNT),
        `attempt ${attempt + 1}`,
      )
      await expect(page.getByText(staleAttachmentsClaimNumber, { exact: true })).toHaveCount(0)

      await page.goBack()
      await expect(rowFor(staleAttachmentsClaimNumber)).toBeVisible()
    })
  }

  test('rejects a stale attachment response after switching the selected organization mid-flight', async ({ page, request }) => {
    await loginAsScopedUser(page, crossOrgReader.email, crossOrgReader.password, tenantId, organizationId)

    const interceptor = await installAttachmentsResponseInterceptor(page)
    const gate = interceptor.arm()

    await page.goto(`/backend/warranty_claims/${staleAttachmentsClaimId}`)
    await expect(page.getByText(staleAttachmentsClaimNumber, { exact: true })).toBeVisible()
    const attachmentsTab = page.getByRole('tab', { name: /^Attachments/ })
    await expect(attachmentsTab).toBeVisible()

    // Wait for the original organization's attachments request to be
    // captured (in flight, gated, snapshot actually fetched) before switching
    // organizations or uploading the extra attachment below — otherwise
    // either could race ahead of the very snapshot this test depends on.
    await gate.ready

    // Switch the selected organization through the real chrome switcher
    // (writes the om_selected_org cookie and bumps the client-side scope
    // version via emitOrganizationScopeChanged) WITHOUT a page reload, while
    // the gated attachments response for the original org is still pending.
    await page.getByRole('button', { name: /^Organization:/ }).click()
    await page.getByRole('button', { name: otherOrgName, exact: true }).click()
    await expect(page.getByText('Claim not found.')).toBeVisible()

    // Make the gated response stale in content, not just timing: add one
    // more real attachment to the claim while that response is still
    // pending, so once it finally lands it carries an outdated count,
    // distinguishable from the fresh one the claim will show once visible
    // again.
    const extraAttachment = await uploadAttachmentFixture(request, adminToken, {
      entityId: ATTACHMENT_ENTITY_ID,
      recordId: staleAttachmentsClaimId!,
      fileName: `wc-8796-stale-extra-${stamp}.txt`,
      mimeType: 'text/plain',
      buffer: Buffer.from(`stale race extra attachment ${stamp}`),
    })
    staleAttachmentIds.push(extraAttachment.id)
    const updatedStaleAttachmentCount = STALE_ATTACHMENT_COUNT + 1

    // Switch back to the claim's own organization, in the same mounted page
    // (no reload). The claim becomes visible again and fetches its
    // attachment count fresh — unblocked, since the gate only ever caught
    // the very first matching request.
    const popover = () => page.getByRole('dialog').or(page.locator('[data-radix-popper-content-wrapper]')).first()
    await page.getByRole('button', { name: /^Organization:/ }).click()
    await expect(popover()).toBeVisible()
    const homeOrgRow = popover()
      .locator('button:not([disabled]):not([aria-disabled="true"]):not([role="combobox"])')
      .filter({ hasNotText: otherOrgName })
      .filter({ hasNotText: /^All organizations$/ })
    await homeOrgRow.first().click()
    await expect(page.getByText(staleAttachmentsClaimNumber, { exact: true })).toBeVisible()
    await expect(
      attachmentsTab.getByText(String(updatedStaleAttachmentCount)),
      'switching back should load the claim\'s fresh, current attachment count',
    ).toBeVisible()

    // The page stays mounted across both organization switches (only the
    // scope version changes), so the held response is consumed by the very
    // component instance now showing the fresh count — exactly the case the
    // effect's `cancelled` guard exists for. Switching back can issue more
    // than one attachments request; let every one of them settle first so
    // nothing fresher is still in flight to overwrite a stale count the
    // moment it renders.
    await interceptor.waitForUngatedRequestsToSettle()
    await expect(attachmentsTab.getByText(String(updatedStaleAttachmentCount))).toBeVisible()
    await startAttachmentsTabCountRecorder(page)

    // Releases the held stale response. `gate.release()` waits until that
    // exact response — matched by its original Request object, never by
    // URL — has fully reached the page, AND flushes a double animation
    // frame so the page has had its real opportunity to parse the JSON
    // body, run the `apiCall` `.then` callback, and commit the resulting
    // `setState` before the assertions below run.
    await gate.release()
    await interceptor.waitForUngatedRequestsToSettle()

    await expect(
      attachmentsTab.getByText(String(updatedStaleAttachmentCount)),
      "the organization-switch's stale, now-delivered response must not revert the claim's fresh attachment count",
    ).toBeVisible()
    // Keeps sampling for a bounded extra window so a slower-than-expected
    // consumer is still caught by a failing assertion rather than a check
    // that ran too early to observe it.
    await assertStaleCountNeverAppears(
      attachmentsTab,
      String(STALE_ATTACHMENT_COUNT),
      'organization switch',
    )
    // The auto-retrying checks above only see the count as it stands now; a
    // stale count committed for a moment and then replaced by a later
    // refetch would slip past them. The recorded history would not.
    expect(
      await readAttachmentsTabCountHistory(page),
      'the stale response must never render its count, not even transiently before a later refetch replaces it',
    ).not.toContain(String(STALE_ATTACHMENT_COUNT))
  })
})
