import { expect, request as playwrightRequest, test, type APIRequestContext, type Browser, type Page } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  isolatedAppInstanceUnavailableReason,
  startIsolatedAppInstance,
  type IsolatedAppInstance,
} from '@open-mercato/core/helpers/integration/appInstance'
import { acknowledgeGlobalNotices } from '@open-mercato/core/helpers/integration/auth'
import { createUserFixture, deleteUserIfExists } from '@open-mercato/core/helpers/integration/authFixtures'
import { getTokenContext } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  buildMinimalDefinitionPayload,
  createWorkflowDefinitionFixture,
  deleteWorkflowDefinitionIfExists,
} from '@open-mercato/core/helpers/integration/workflowsFixtures'
import {
  TOUR_ID,
  listTours,
  openStandaloneToggle,
  readGuidedToursConfig,
  type StandaloneToggleHandle,
} from './helpers/standaloneToggle'

/**
 * TC-GUIDED-TOURS-STANDALONE-002: standalone guided tours UI (help menu, dialog, popover, deep link, resume).
 * Source spec: .ai/specs/2026-12-10-guided-tours-module.md (Integration test coverage, standalone UI).
 *
 * Environment: starts a dedicated isolated app instance with GUIDED_TOUR_ENABLED=true in the
 * ephemeral integration runtime (skipped only outside ephemeral). Each test signs in as a freshly
 * created admin-role user on the isolated instance so tour progress starts empty and never leaks
 * into the shared admin account; the tenant toggle is enabled in setup and restored in teardown.
 */

const PASSWORD = 'StrongSecret123!'
const DEFINITIONS_PATH = '/backend/definitions'
const ROW_ANCHOR = 'workflows.definitions.row'
const HOST_SELECTOR = '[data-slot="guided-tour-host"]'
const unavailableReason = isolatedAppInstanceUnavailableReason()

async function signInViaApi(page: Page, email: string, baseUrl: string): Promise<void> {
  await acknowledgeGlobalNotices(page, baseUrl)
  const form = new URLSearchParams()
  form.set('email', email)
  form.set('password', PASSWORD)
  const response = await page.request.post(`${baseUrl}/api/auth/login`, {
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    data: form.toString(),
  })
  expect(response.ok(), 'API login for the fixture user should succeed').toBe(true)
}

async function withIsolatedPage<T>(
  browser: Browser,
  baseUrl: string,
  email: string,
  run: (page: Page) => Promise<T>,
): Promise<T> {
  const context = await browser.newContext({ baseURL: baseUrl })
  try {
    const page = await context.newPage()
    await signInViaApi(page, email, baseUrl)
    return await run(page)
  } finally {
    await context.close()
  }
}

async function openGuidedToursDialog(page: Page) {
  await page.getByTestId('profile-dropdown-trigger').click()
  await page.getByTestId('profile-dropdown').getByText('Guided tours', { exact: true }).click()
  const dialog = page.getByTestId('guided-tours-dialog')
  await expect(dialog).toBeVisible()
  return dialog
}

test.describe('TC-GUIDED-TOURS-STANDALONE-002: standalone guided tours UI', () => {
  test.skip(unavailableReason !== null, `Dedicated app instance ${unavailableReason}`)
  test.describe.configure({ mode: 'serial' })

  let instance: IsolatedAppInstance | null = null
  let apiContext: APIRequestContext | null = null
  let adminToken = ''
  let toggle: StandaloneToggleHandle | null = null
  let definitionId: string | null = null
  let userId: string | null = null
  let userEmail = ''
  let userToken = ''

  const baseUrl = (): string => {
    if (!instance) throw new Error('[internal] isolated guided-tours app instance is not running')
    return instance.baseUrl
  }

  test.beforeAll(async ({ request }) => {
    test.setTimeout(240_000)
    const startedAt = Date.now()
    instance = await startIsolatedAppInstance({
      env: { GUIDED_TOUR_ENABLED: 'true' },
    })
    console.log(`[TC-GUIDED-TOURS-STANDALONE-002] isolated instance ready in ${Date.now() - startedAt}ms at ${instance.baseUrl}`)
    apiContext = await playwrightRequest.newContext({ baseURL: instance.baseUrl })
    adminToken = await getAuthToken(request, 'admin')
    const config = await readGuidedToursConfig(apiContext, adminToken, instance.baseUrl)
    expect(config?.enabled, 'Isolated instance should have GUIDED_TOUR_ENABLED=true').toBe(true)
    toggle = await openStandaloneToggle(apiContext, adminToken, instance.baseUrl)
    if (!toggle) {
      throw new Error('[internal] The guided_tours.standalone feature toggle is not seeded for this tenant')
    }
    expect(await toggle.set(true)).toBe(true)
    definitionId = await createWorkflowDefinitionFixture(
      request,
      adminToken,
      buildMinimalDefinitionPayload(Date.now(), '-gt'),
    )
    userEmail = `gt-standalone-ui-${Date.now()}@example.com`
    userId = await createUserFixture(request, adminToken, {
      email: userEmail,
      password: PASSWORD,
      organizationId: getTokenContext(adminToken).organizationId,
      roles: ['admin'],
    })
    userToken = await getAuthToken(request, userEmail, PASSWORD)
  })

  test.afterAll(async ({ request }) => {
    try {
      await deleteWorkflowDefinitionIfExists(request, adminToken, definitionId)
      await deleteUserIfExists(request, adminToken, userId)
      await toggle?.restore()
    } finally {
      await apiContext?.dispose()
      await instance?.stop()
    }
  })

  test.beforeEach(({}, testInfo) => {
    testInfo.setTimeout(90_000)
  })

  test('help menu opens the dialog, Start shows the popover, Escape dismisses and the dialog offers Restart', async ({ browser, request }) => {
    await withIsolatedPage(browser, baseUrl(), userEmail, async (page) => {
      await page.goto(DEFINITIONS_PATH)
      const dialog = await openGuidedToursDialog(page)
      const row = dialog.getByTestId(`guided-tour-${TOUR_ID}`)
      await expect(row).toBeVisible()
      await row.getByRole('button', { name: 'Start' }).click()
      await expect(dialog).toBeHidden()

      const host = page.locator(HOST_SELECTOR)
      await expect(host).toHaveAttribute('data-anchor', ROW_ANCHOR)
      await expect(page.locator(`[data-tour="${ROW_ANCHOR}"]`).first()).toBeVisible()

      await page.keyboard.press('Escape')
      await expect(host).toHaveCount(0)
      await expect
        .poll(async () => (await listTours(request, userToken, baseUrl())).items.find((item) => item.id === TOUR_ID)?.state?.status)
        .toBe('dismissed')

      const reopened = await openGuidedToursDialog(page)
      await expect(reopened.getByTestId(`guided-tour-${TOUR_ID}`).getByRole('button', { name: 'Restart' })).toBeVisible()
    })
  })

  test('the ?tour= deep link starts the tour and strips the parameter', async ({ browser }) => {
    await withIsolatedPage(browser, baseUrl(), userEmail, async (page) => {
      await page.goto(`${DEFINITIONS_PATH}?tour=${TOUR_ID}`)
      await expect(page.locator(HOST_SELECTOR)).toHaveAttribute('data-anchor', ROW_ANCHOR)
      await expect.poll(() => new URL(page.url()).searchParams.has('tour')).toBe(false)
    })
  })

  test('reloading resumes the in-progress tour at the saved step', async ({ browser, request }) => {
    await withIsolatedPage(browser, baseUrl(), userEmail, async (page) => {
      await page.goto(`${DEFINITIONS_PATH}?tour=${TOUR_ID}`)
      await expect(page.locator(HOST_SELECTOR)).toHaveAttribute('data-anchor', ROW_ANCHOR)
      await expect
        .poll(async () => (await listTours(request, userToken, baseUrl())).items.find((item) => item.id === TOUR_ID)?.state?.stepKey)
        .toBe('pick-definition')

      await page.reload()
      await expect(page.locator(HOST_SELECTOR)).toHaveAttribute('data-anchor', ROW_ANCHOR)
      const state = (await listTours(request, userToken, baseUrl())).items.find((item) => item.id === TOUR_ID)?.state
      expect(state?.status).toBe('in_progress')
      expect(state?.stepKey).toBe('pick-definition')
    })
  })

  test('the dialog offers Continue for an in-progress tour', async ({ browser, request }) => {
    await withIsolatedPage(browser, baseUrl(), userEmail, async (page) => {
      await page.goto(`${DEFINITIONS_PATH}?tour=${TOUR_ID}`)
      await expect(page.locator(HOST_SELECTOR)).toHaveAttribute('data-anchor', ROW_ANCHOR)
      await expect
        .poll(async () => (await listTours(request, userToken, baseUrl())).items.find((item) => item.id === TOUR_ID)?.state?.status)
        .toBe('in_progress')

      const dialog = await openGuidedToursDialog(page)
      const row = dialog.getByTestId(`guided-tour-${TOUR_ID}`)
      await expect(row.getByText('Step 1 of 4')).toBeVisible()
      await expect(row.getByRole('button', { name: 'Continue' })).toBeVisible()
    })
  })
})
