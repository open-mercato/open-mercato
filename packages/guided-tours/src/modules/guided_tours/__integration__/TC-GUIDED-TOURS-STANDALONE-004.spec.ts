import { expect, request as playwrightRequest, test, type APIRequestContext, type Page } from '@playwright/test'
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
import { TOUR_ID, openStandaloneToggle, type StandaloneToggleHandle } from './helpers/standaloneToggle'

/**
 * TC-GUIDED-TOURS-STANDALONE-004: the "Review the steps" popover of the workflows first-run tour
 * stays inside a 1440 x 900 viewport, so its Next button is reachable (issue #12729).
 *
 * Environment: starts a dedicated isolated app instance with GUIDED_TOUR_ENABLED=true in the
 * ephemeral integration runtime (skipped only outside it). The instance shares the database with
 * the shared app, so fixtures and the tenant toggle are written through the shared app's API.
 */

const PASSWORD = 'StrongSecret123!'
const VIEWPORT = { width: 1440, height: 900 }
const DEFINITIONS_PATH = '/backend/definitions'
const ROW_ANCHOR = 'workflows.definitions.row'
const STEPS_ANCHOR = 'workflows.definition.steps'
const HOST_SELECTOR = '[data-slot="guided-tour-host"]'
const POPOVER_SELECTOR = '[data-guided-tour-ui][role="dialog"]'
const unavailableReason = isolatedAppInstanceUnavailableReason()

async function signInWithPolishLocale(page: Page, baseUrl: string, email: string): Promise<void> {
  await acknowledgeGlobalNotices(page, baseUrl)
  await page.context().addCookies([{ name: 'locale', value: 'pl', url: baseUrl, sameSite: 'Lax' }])
  const form = new URLSearchParams()
  form.set('email', email)
  form.set('password', PASSWORD)
  const response = await page.request.post(`${baseUrl}/api/auth/login`, {
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    data: form.toString(),
  })
  expect(response.ok(), 'API login for the fixture user should succeed').toBe(true)
}

test.describe('TC-GUIDED-TOURS-STANDALONE-004: workflows first-run tour popover stays in the viewport', () => {
  test.skip(unavailableReason !== null, `Dedicated app instance ${unavailableReason}`)

  let instance: IsolatedAppInstance | null = null
  let api: APIRequestContext | null = null
  let adminToken = ''
  let toggle: StandaloneToggleHandle | null = null
  let definitionId: string | null = null
  let workflowName = ''
  let userId: string | null = null
  let userEmail = ''

  test.beforeAll(async () => {
    test.setTimeout(240_000)
    instance = await startIsolatedAppInstance({ env: { GUIDED_TOUR_ENABLED: 'true' } })
    const request = await playwrightRequest.newContext()
    api = request
    adminToken = await getAuthToken(request, 'admin')
    toggle = await openStandaloneToggle(request, adminToken)
    expect(toggle, 'The guided_tours.standalone feature toggle should be seeded for this tenant').not.toBeNull()
    expect(await toggle!.set(true)).toBe(true)

    const payload = buildMinimalDefinitionPayload(Date.now(), '-gt-12729')
    workflowName = payload.workflowName
    definitionId = await createWorkflowDefinitionFixture(request, adminToken, payload)
    userEmail = `gt-12729-${Date.now()}@example.com`
    userId = await createUserFixture(request, adminToken, {
      email: userEmail,
      password: PASSWORD,
      organizationId: getTokenContext(adminToken).organizationId,
      roles: ['admin'],
    })
  })

  test.afterAll(async () => {
    try {
      if (api) {
        await deleteWorkflowDefinitionIfExists(api, adminToken, definitionId)
        await deleteUserIfExists(api, adminToken, userId)
        await toggle?.restore()
      }
    } finally {
      await api?.dispose()
      await instance?.stop()
    }
  })

  test('Next on "Review the steps" is inside a 1440x900 viewport in Polish', async ({ browser }) => {
    test.setTimeout(120_000)
    const baseUrl = instance!.baseUrl
    const context = await browser.newContext({ baseURL: baseUrl, viewport: VIEWPORT })
    try {
      const page = await context.newPage()
      await signInWithPolishLocale(page, baseUrl, userEmail)
      await page.goto(DEFINITIONS_PATH)

      await page.getByRole('main').getByRole('button', { name: /^Filtry$/ }).click()
      await page.getByPlaceholder('Szukaj po nazwie lub ID przepływu...', { exact: true }).fill(workflowName)
      const filteredList = page.waitForResponse((response) => {
        const url = new URL(response.url())
        return url.pathname === '/api/workflows/definitions' && url.searchParams.get('search') === workflowName
      })
      await page.getByRole('button', { name: /^Zastosuj$/ }).first().click()
      expect((await filteredList).ok()).toBe(true)
      const row = page.locator(`[data-tour="${ROW_ANCHOR}"]`).filter({ hasText: workflowName })
      await expect(row).toHaveCount(1)

      await page.getByTestId('profile-dropdown-trigger').click()
      await page.getByTestId('profile-dropdown').getByRole('menuitem', { name: 'Przewodniki po aplikacji', exact: true }).click()
      const dialog = page.getByTestId('guided-tours-dialog')
      await dialog.getByTestId(`guided-tour-${TOUR_ID}`).getByRole('button', { name: 'Rozpocznij' }).click()
      await expect(dialog).toBeHidden()

      const host = page.locator(HOST_SELECTOR)
      await expect(host).toHaveAttribute('data-anchor', ROW_ANCHOR)
      await row.click()
      await expect(page).toHaveURL(/\/backend\/definitions\/visual-editor/)
      await expect(host).toHaveAttribute('data-anchor', STEPS_ANCHOR)

      const popover = page.locator(POPOVER_SELECTOR)
      await expect(popover.getByRole('heading', { name: 'Przejrzyj kroki' })).toBeVisible()
      const next = popover.getByRole('button', { name: 'Dalej', exact: true })
      await expect(next).toBeInViewport({ ratio: 1 })
      await expect(popover).toBeInViewport({ ratio: 1 })

      await next.click()
      await expect(host).toHaveAttribute('data-anchor', 'workflows.definition.start-button')
    } finally {
      await context.close()
    }
  })
})
