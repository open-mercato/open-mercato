import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { matchFeature } from '@open-mercato/shared/lib/auth/featureMatch'
import { resolveForcedLocale } from '@open-mercato/shared/lib/i18n/locale'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import { isChannelSeedingAvailable } from '@open-mercato/core/helpers/integration/communicationChannelsFixtures'
import { uniqueSuffix } from '@open-mercato/core/helpers/integration/customerAccountsFixtures'
import { expectId, getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { openActivityTab } from './helpers/openActivityTab'
import {
  SEEDING_SKIP_REASON,
  SUMMARIZE_FEATURE,
  countSummaryRowsForEntity,
  createSummaryActor,
  createSummaryFixtureTracker,
  createSummaryPerson,
  finishSummaryScenario,
  seedInboundEmail,
  seedMailbox,
  sendReplyOnPerson,
  settleEmailQueues,
  startSummaryHarness,
  type SummaryHarness,
} from './helpers/emailThreadSummary'

export const integrationMeta = { dependsOnModules: ['communication_channels', 'messages', 'ai_assistant'] }

const COOKIE_LOCALE = 'en'
const EMPLOYEE_ROLE_NAME = 'employee'
const MANAGE_INTERACTIONS_FEATURE = 'customers.interactions.manage'
const STORED_SENTIMENT = 'negative'
const integrationDirectory = path.dirname(fileURLToPath(import.meta.url))

function readCustomersMessages(locale: string): Record<string, string> {
  const localized = path.join(integrationDirectory, '../i18n', `${locale}.json`)
  const source = existsSync(localized) ? localized : path.join(integrationDirectory, '../i18n/en.json')
  const parsed: unknown = JSON.parse(readFileSync(source, 'utf8'))
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('[internal] the customers locale file is not a key map')
  }
  return Object.fromEntries(
    Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
  )
}

function requireMessage(messages: Record<string, string>, key: string): string {
  const message = messages[key]
  if (!message) throw new Error(`[internal] the customers locale file is missing "${key}"`)
  return message
}

async function readEmployeeRoleFeatures(
  request: APIRequestContext,
  adminToken: string,
  tenantId: string,
): Promise<string[]> {
  const listResponse = await apiRequest(
    request,
    'GET',
    `/api/auth/roles?pageSize=100&search=${encodeURIComponent(EMPLOYEE_ROLE_NAME)}`,
    { token: adminToken },
  )
  expect(listResponse.status(), 'GET /api/auth/roles should return 200').toBe(200)
  const listBody = await readJsonSafe<{
    items?: Array<{ id?: string; name?: string; tenantId?: string | null }>
  }>(listResponse)
  const role = (listBody?.items ?? []).find(
    (item) => item.name === EMPLOYEE_ROLE_NAME && (item.tenantId ?? tenantId) === tenantId,
  )
  const roleId = expectId(role?.id, 'the tenant should have the default employee role')
  const aclResponse = await apiRequest(request, 'GET', `/api/auth/roles/acl?roleId=${encodeURIComponent(roleId)}`, {
    token: adminToken,
  })
  expect(aclResponse.status(), 'GET /api/auth/roles/acl should return 200').toBe(200)
  const aclBody = await readJsonSafe<{ features?: string[] }>(aclResponse)
  return Array.isArray(aclBody?.features) ? aclBody.features : []
}

/**
 * TC-CRM-EMAIL-SUM-005: the Summarize toggle on an email row of the Person
 * page activity timeline.
 *
 * The UI user owns the seeded mailbox and holds the default employee features
 * without `customers.email.summarize`, so the app server can only answer a
 * stored row (a miss would answer `forbidden`) and can never call a model. The
 * row is stored first, in-process, through `customers.email_thread_summaries.create`
 * with the window and hash that `resolveEmailThreadMembership` and
 * `computeMessageSetDigest` give for that user and the request locale.
 *
 * The toggle then shows the stored summary (the intercepted response says
 * `cached: true`), the sentiment badge and its tooltip; toggling back shows the
 * email preview; Enter on the toggle toggles it without opening the row's edit
 * dialog.
 * Spec: .ai/specs/2026-12-18-crm-email-thread-summary.md (Phase 3)
 */
test.describe('TC-CRM-EMAIL-SUM-005: Summarize toggle on the Person activity timeline', () => {
  test('the email row shows the stored summary, its sentiment and tooltip, and toggles back', async ({ page, request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    test.skip(!(await isChannelSeedingAvailable(request, adminToken)), SEEDING_SKIP_REASON)

    const stamp = uniqueSuffix()
    const threadId = randomUUID()
    const locale = resolveForcedLocale(process.env) ?? COOKIE_LOCALE
    const messages = readCustomersMessages(locale)
    const tracker = createSummaryFixtureTracker(adminToken)
    let harness: SummaryHarness | null = null
    try {
      const employeeFeatures = await readEmployeeRoleFeatures(request, adminToken, getTokenScope(adminToken).tenantId)
      expect(employeeFeatures, 'the employee role runs the integrations enricher chain').toContain('integrations.view')
      expect(employeeFeatures, 'the employee role may generate summaries by default').toContain(SUMMARIZE_FEATURE)
      const uiFeatures = Array.from(
        new Set([...employeeFeatures.filter((feature) => feature !== SUMMARIZE_FEATURE), MANAGE_INTERACTIONS_FEATURE]),
      )
      expect(
        uiFeatures.some((granted) => matchFeature(SUMMARIZE_FEATURE, granted)),
        'the UI user must not be able to generate a summary',
      ).toBe(false)

      const uiUser = await createSummaryActor(request, tracker, { label: 'ui', features: uiFeatures })
      const personEmail = `crm-email-sum-005-${stamp}@example.com`
      const personId = await createSummaryPerson(request, tracker, uiUser.token, {
        label: `Sum005 ${stamp}`,
        primaryEmail: personEmail,
      })
      const mailbox = await seedMailbox(request, tracker, uiUser.token, '005')
      const inboundSubject = `Summary UI inbound ${stamp}`
      const inboundBody = `The delivery for order ${stamp} arrived damaged.`
      const inbound = await seedInboundEmail(request, tracker, uiUser.token, {
        mailbox,
        personId,
        from: personEmail,
        subject: inboundSubject,
        bodyText: inboundBody,
        threadId,
        messageId: `<sum-005-inbound-${stamp}@example.com>`,
      })
      await sendReplyOnPerson(request, tracker, uiUser.token, {
        mailbox,
        personId,
        to: personEmail,
        subject: `Summary UI answer ${stamp}`,
        body: `A replacement for order ${stamp} ships tomorrow.`,
        parentMessageId: inbound.messageId,
      })

      await settleEmailQueues()
      harness = await startSummaryHarness()
      const storedSummary = `Stored UI summary ${stamp}: the customer reports a damaged delivery.`
      const stored = await harness.storeSummary({
        token: uiUser.token,
        personId,
        anchorLinkId: inbound.linkId,
        locale,
        summary: storedSummary,
        sentiment: STORED_SENTIMENT,
      })
      expect(stored.result, 'the summary row is inserted through the command').toMatchObject({ inserted: true })
      expect(stored.messageCount, 'the window holds the inbound email and the reply').toBe(2)
      expect(await countSummaryRowsForEntity(personId)).toBe(1)

      await setAuthSessionCookies(page, uiUser.token, { locale: COOKIE_LOCALE })
      await page.goto(`/backend/customers/people-v2/${personId}?tab=activities`, { waitUntil: 'domcontentloaded' })
      await openActivityTab(page, 'people')

      const row = page.getByTestId('activity-timeline-item').filter({ hasText: inboundSubject }).first()
      await expect(row).toBeVisible()
      const toggle = row.getByTestId('email-summary-toggle')
      const summaryView = row.getByTestId('email-thread-summary')
      const preview = row.getByText(inboundBody, { exact: true })
      const visiblePreview = preview.first()
      await expect(toggle).toBeVisible()
      await expect(toggle).toHaveAttribute('aria-pressed', 'false')
      await expect(toggle).toContainText(requireMessage(messages, 'customers.emailSummary.toggle.summarize'))
      await expect(visiblePreview).toBeVisible()

      const summaryPath = `/api/customers/interactions/${inbound.interactionId}/thread-summary`
      const summaryResponse = page.waitForResponse(
        (response) => new URL(response.url()).pathname === summaryPath && response.request().method() === 'POST',
      )
      await toggle.click()
      const response = await summaryResponse
      expect(response.status(), 'the summary request succeeds').toBe(200)
      const payload: unknown = await response.json()
      expect(payload, 'the app server answers from the stored row').toMatchObject({
        ok: true,
        cached: true,
        summary: storedSummary,
        sentiment: STORED_SENTIMENT,
        messageCount: 2,
      })

      await expect(row.getByTestId('email-thread-summary-text')).toHaveText(storedSummary)
      await expect(summaryView).toContainText(
        requireMessage(messages, 'customers.emailSummary.footer').replace('{count}', '2'),
      )
      await expect(summaryView).toContainText(requireMessage(messages, 'customers.emailSummary.sentiment.negative'))
      await expect(toggle).toHaveAttribute('aria-pressed', 'true')
      await expect(toggle).toContainText(requireMessage(messages, 'customers.emailSummary.toggle.showEmail'))
      await expect(preview).toHaveCount(0)

      const sentimentInfo = summaryView.getByRole('button', {
        name: requireMessage(messages, 'customers.emailSummary.sentiment.infoAria'),
      })
      const tooltip = page.getByRole('tooltip')
      await expect
        .poll(
          async () => {
            await sentimentInfo.hover()
            return tooltip.isVisible()
          },
          { message: 'hovering the info button shows the sentiment tooltip' },
        )
        .toBe(true)
      await expect(tooltip).toContainText(requireMessage(messages, 'customers.emailSummary.sentiment.tooltip'))
      await page.mouse.move(0, 0)

      await toggle.click()
      await expect(summaryView).toHaveCount(0)
      await expect(visiblePreview).toBeVisible()
      await expect(toggle).toHaveAttribute('aria-pressed', 'false')

      await expect(row, 'the row is an edit entry point').toHaveAttribute('role', 'button')
      await toggle.focus()
      await page.keyboard.press('Enter')
      await expect(row.getByTestId('email-thread-summary-text')).toHaveText(storedSummary)
      await expect(toggle).toHaveAttribute('aria-pressed', 'true')
      await expect(page.getByRole('dialog'), 'Enter on the toggle does not open the edit dialog').toHaveCount(0)

      expect(harness.llm.requests, 'the test process never calls the model').toHaveLength(0)
      expect(await countSummaryRowsForEntity(personId), 'the UI stores no further row').toBe(1)
    } finally {
      await finishSummaryScenario(request, tracker, harness)
    }
  })
})
