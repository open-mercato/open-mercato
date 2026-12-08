import { randomUUID } from 'node:crypto'
import { expect, test, type Page } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import {
  clearCapturedSystemEmails,
  type CapturedTestSeedEmail,
  isChannelSeedingAvailable,
  seedSystemEmailChannel,
  waitForCapturedSystemEmail,
} from '@open-mercato/core/helpers/integration/communicationChannelsFixtures'
import { getTokenContext } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  cleanupPortalFixtures,
  createCompany,
  createPerson,
  createPortalActor,
  createPortalFixtureRegistry,
  createPortalRole,
  getPortalQuote,
  listPortalQuoteIds,
  PORTAL_QUOTE_UI,
  PORTAL_QUOTES_ACCEPT,
  PORTAL_QUOTES_FULL_ACCESS,
  PORTAL_QUOTES_VIEW,
  portalQuotePagePath,
  PUBLIC_QUOTE_LINK_PATTERN,
  resolveOrganizationSlug,
  sendQuoteLinkTarget,
  setQuoteRecipientEmail,
  withCustomerUserSignInState,
  withPortalEnabledOverride,
} from './helpers/portalQuotes'
import {
  createQuoteWithLines,
  createStaffUserWithFeatures,
  deleteStaffUser,
  getQuoteCustomerSettings,
  putQuoteCustomerSettings,
  readBody,
  saveQuoteCustomerSettings,
  type QuoteCustomerSettings,
  type StaffUserFixture,
  withQuoteCustomerSettings,
} from './helpers/quoteViews'

export const integrationMeta = { dependsOnModules: ['sales', 'customer_accounts', 'portal'] }

/**
 * TC-SALES-QV-012: quote e-mails routed to the customer portal (Phase 4, Q6, Q7).
 * Spec: .ai/specs/2026-12-02-sales-quote-view-tracking-and-pdf.md (Phase 4 › POST /api/sales/quotes/send, Q6)
 *
 * Covers: a user with `sales.settings.manage` only can change `portalLinksEnabled`, and a PUT
 * omitting it keeps the stored value; sending to a linked portal user answers `linkTarget: 'portal'`
 * and the captured e-mail carries the portal URL, the portal CTA and the sign-in hint and no
 * `/quote/` URL; the CC copy still carries no link; the routed recipient sees the company quote in
 * the portal list (the `sent_to_email_hash` branch) and can open it. Each of these gives `public`:
 * `portal_links_enabled` off (the default), an unlinked recipient (whose e-mail keeps the public
 * link), a colleague the quote is not addressed to, a recipient without `portal.quotes.view` or
 * without `portal.quotes.accept`, `portal_enabled` off, and a recipient without a password, with an
 * unverified e-mail or locked. The send dialog's flash says the quote went via the portal.
 *
 * E-mail assertions need the test channel seeding (`OM_ENABLE_TEST_CHANNEL_SEEDING`) and are
 * skipped otherwise, as in TC-SALES-8460.
 */
function emailBody(email: CapturedTestSeedEmail): string {
  return `${email.content.text ?? ''}\n${email.content.html ?? ''}`
}

function isQuoteEmailTo(email: CapturedTestSeedEmail, recipient: string): boolean {
  return email.metadata?.to === recipient && String(email.metadata?.subject ?? '').startsWith('Quote ')
}

async function openSendDialog(page: Page) {
  const sendAction = page.getByRole('menuitem', { name: 'Send to customer', exact: true })
  await expect(async () => {
    await page.mouse.move(0, 0)
    await page.getByRole('button', { name: 'Actions', exact: true }).hover()
    await expect(sendAction).toBeVisible({ timeout: 2_000 })
  }).toPass({ timeout: 20_000 })
  await sendAction.click()
  const dialog = page.getByRole('dialog', { name: 'Send quote to customer' })
  await expect(dialog).toBeVisible()
  return dialog
}

test.describe('TC-SALES-QV-012: portal links in quote e-mails', () => {
  test('the settings switch: settings.manage alone may change it, and an omitted value is kept', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const { tenantId, organizationId } = getTokenContext(adminToken)
    let settingsOnly: StaffUserFixture | null = null
    try {
      settingsOnly = await createStaffUserWithFeatures(request, adminToken, {
        tenantId,
        organizationId,
        features: ['sales.settings.manage'],
      })
      const settingsUser = settingsOnly
      await withQuoteCustomerSettings(request, adminToken, { portalLinksEnabled: false }, async (stored) => {
        const switchedOn = await putQuoteCustomerSettings(
          request,
          settingsUser.token,
          {
            trackingMode: stored.trackingMode,
            retentionDays: stored.retentionDays,
            privacyPolicyUrl: stored.privacyPolicyUrl,
            portalLinksEnabled: true,
          },
          { updatedAt: stored.updatedAt },
        )
        expect(switchedOn.status(), 'portalLinksEnabled needs only sales.settings.manage').toBe(200)
        const switchedOnBody = await readBody<QuoteCustomerSettings>(switchedOn)
        expect(switchedOnBody.portalLinksEnabled).toBe(true)

        const omitted = await putQuoteCustomerSettings(
          request,
          settingsUser.token,
          {
            trackingMode: stored.trackingMode,
            retentionDays: stored.retentionDays,
            privacyPolicyUrl: stored.privacyPolicyUrl,
          },
          { updatedAt: switchedOnBody.updatedAt },
        )
        expect(omitted.status()).toBe(200)
        expect((await readBody<QuoteCustomerSettings>(omitted)).portalLinksEnabled, 'an omitted switch keeps the stored value').toBe(true)
        expect((await getQuoteCustomerSettings(request, adminToken)).portalLinksEnabled).toBe(true)
      })
    } finally {
      await deleteStaffUser(request, adminToken, settingsOnly)
    }
  })

  test('send routing: the portal link and every Q6 miss', async ({ request }) => {
    test.setTimeout(300_000)
    const adminToken = await getAuthToken(request, 'admin')
    const { tenantId, organizationId } = getTokenContext(adminToken)
    const orgSlug = await resolveOrganizationSlug(request, adminToken, tenantId, organizationId)
    const registry = createPortalFixtureRegistry()
    const stamp = randomUUID().slice(0, 8)
    const ccAddress = `qa-qv-012-cc-${stamp}@example.test`
    const unlinkedAddress = `qa-qv-012-unlinked-${stamp}@example.test`
    try {
      const fullRole = await createPortalRole(request, adminToken, registry, PORTAL_QUOTES_FULL_ACCESS)
      const viewOnlyRole = await createPortalRole(request, adminToken, registry, [PORTAL_QUOTES_VIEW])
      const acceptOnlyRole = await createPortalRole(request, adminToken, registry, [PORTAL_QUOTES_ACCEPT])
      const company = await createCompany(request, adminToken, registry, 'Routing')
      const person = await createPerson(request, adminToken, registry, { label: 'Routing person' })
      const colleaguePerson = await createPerson(request, adminToken, registry, { label: 'Routing colleague', companyEntityId: company })
      const recipient = await createPortalActor(request, adminToken, registry, {
        tenantId,
        roleId: fullRole,
        customerEntityId: company,
        label: 'Routing recipient',
      })
      const colleague = await createPortalActor(request, adminToken, registry, {
        tenantId,
        roleId: fullRole,
        customerEntityId: company,
        personEntityId: colleaguePerson,
        label: 'Routing colleague',
      })
      const viewOnly = await createPortalActor(request, adminToken, registry, {
        tenantId,
        roleId: viewOnlyRole,
        customerEntityId: company,
        label: 'Routing view only',
      })
      const acceptOnly = await createPortalActor(request, adminToken, registry, {
        tenantId,
        roleId: acceptOnlyRole,
        customerEntityId: company,
        label: 'Routing accept only',
      })

      const companyQuote = await createQuoteWithLines(request, adminToken, { data: { customerEntityId: company } })
      registry.quoteIds.push(companyQuote)
      const personQuote = await createQuoteWithLines(request, adminToken, { data: { customerEntityId: person } })
      registry.quoteIds.push(personQuote)

      const seedingAvailable = await isChannelSeedingAvailable(request, adminToken)
      if (seedingAvailable) await seedSystemEmailChannel(request, adminToken)

      const sendTo = async (quoteId: string, email: string, cc: string[] = []) => {
        await setQuoteRecipientEmail(request, adminToken, quoteId, email)
        return sendQuoteLinkTarget(request, adminToken, quoteId, cc)
      }

      await withQuoteCustomerSettings(request, adminToken, { portalLinksEnabled: false }, async () => {
        expect(await sendTo(companyQuote, recipient.email), 'portal_links_enabled off (the default)').toBe('public')

        await saveQuoteCustomerSettings(request, adminToken, { portalLinksEnabled: true })

        if (seedingAvailable) await clearCapturedSystemEmails(request, adminToken)
        expect(await sendTo(companyQuote, recipient.email, [ccAddress]), 'a linked portal recipient').toBe('portal')
        if (seedingAvailable) {
          const routed = await waitForCapturedSystemEmail(
            request,
            adminToken,
            (email) => isQuoteEmailTo(email, recipient.email),
            { description: 'the portal-routed quote e-mail' },
          )
          const body = emailBody(routed)
          expect(body, 'the e-mail links to the portal quote page').toContain(portalQuotePagePath(orgSlug, companyQuote))
          expect(body, 'no public token link in a portal-routed e-mail').not.toMatch(PUBLIC_QUOTE_LINK_PATTERN)
          expect(body).toContain(PORTAL_QUOTE_UI.emailPortalCta)
          expect(body).toContain(PORTAL_QUOTE_UI.emailSignInHint(recipient.email))
          const ccCopy = await waitForCapturedSystemEmail(
            request,
            adminToken,
            (email) => isQuoteEmailTo(email, ccAddress),
            { description: 'the CC copy' },
          )
          const ccBody = emailBody(ccCopy)
          expect(ccBody, 'a CC copy carries no public link').not.toMatch(PUBLIC_QUOTE_LINK_PATTERN)
          expect(ccBody, 'a CC copy carries no portal link').not.toContain(portalQuotePagePath(orgSlug, companyQuote))
          expect(ccBody, 'a CC copy carries no sign-in hint').not.toContain(PORTAL_QUOTE_UI.emailSignInHint(recipient.email))
        }

        expect(await listPortalQuoteIds(request, recipient.session), 'the sent_to_email_hash branch').toContain(companyQuote)
        expect((await getPortalQuote(request, recipient.session, companyQuote)).status, 'the routed recipient opens the quote').toBe(200)

        if (seedingAvailable) await clearCapturedSystemEmails(request, adminToken)
        expect(await sendTo(companyQuote, unlinkedAddress), 'a recipient without a portal account').toBe('public')
        if (seedingAvailable) {
          const publicEmail = await waitForCapturedSystemEmail(
            request,
            adminToken,
            (email) => isQuoteEmailTo(email, unlinkedAddress),
            { description: 'the public-link quote e-mail' },
          )
          expect(emailBody(publicEmail), 'the fallback keeps the public link').toMatch(PUBLIC_QUOTE_LINK_PATTERN)
          expect(emailBody(publicEmail)).not.toContain(PORTAL_QUOTE_UI.emailPortalCta)
        }

        expect(await sendTo(companyQuote, viewOnly.email), 'a recipient without portal.quotes.accept').toBe('public')
        expect(await sendTo(companyQuote, acceptOnly.email), 'a recipient without portal.quotes.view').toBe('public')

        expect(await sendTo(personQuote, colleague.email), 'a colleague the quote is not addressed to').toBe('public')
        expect(await listPortalQuoteIds(request, colleague.session)).not.toContain(personQuote)

        await withPortalEnabledOverride(request, adminToken, false, async () => {
          expect(await sendTo(companyQuote, recipient.email), 'portal_enabled off').toBe('public')
        })

        await withCustomerUserSignInState(recipient.id, { password_hash: null }, async () => {
          expect(await sendTo(companyQuote, recipient.email), 'a recipient without a password').toBe('public')
        })
        await withCustomerUserSignInState(recipient.id, { email_verified_at: null }, async () => {
          expect(await sendTo(companyQuote, recipient.email), 'a recipient with an unverified e-mail').toBe('public')
        })
        await withCustomerUserSignInState(recipient.id, { locked_until: new Date(Date.now() + 3_600_000) }, async () => {
          expect(await sendTo(companyQuote, recipient.email), 'a locked recipient').toBe('public')
        })

        expect(await sendTo(companyQuote, recipient.email), 'restored conditions route to the portal again').toBe('portal')
      })
    } finally {
      await cleanupPortalFixtures(request, adminToken, registry)
    }
  })

  test('the send dialog flash names the portal', async ({ page, request }) => {
    test.setTimeout(180_000)
    const adminToken = await getAuthToken(request, 'admin')
    const { tenantId } = getTokenContext(adminToken)
    const registry = createPortalFixtureRegistry()
    try {
      const fullRole = await createPortalRole(request, adminToken, registry, PORTAL_QUOTES_FULL_ACCESS)
      const company = await createCompany(request, adminToken, registry, 'Flash')
      const recipient = await createPortalActor(request, adminToken, registry, {
        tenantId,
        roleId: fullRole,
        customerEntityId: company,
        label: 'Flash recipient',
      })
      const quoteId = await createQuoteWithLines(request, adminToken, { data: { customerEntityId: company } })
      registry.quoteIds.push(quoteId)
      await setQuoteRecipientEmail(request, adminToken, quoteId, recipient.email)
      if (await isChannelSeedingAvailable(request, adminToken)) await seedSystemEmailChannel(request, adminToken)

      await withQuoteCustomerSettings(request, adminToken, { portalLinksEnabled: true }, async () => {
        await login(page, 'admin')
        await page.goto(`/backend/sales/quotes/${encodeURIComponent(quoteId)}`, { waitUntil: 'domcontentloaded' })
        const dialog = await openSendDialog(page)
        await expect(dialog.getByText(`Email will be sent to: ${recipient.email}`)).toBeVisible()
        const sendResponse = page.waitForResponse(
          (response) => response.url().includes('/api/sales/quotes/send') && response.request().method() === 'POST',
        )
        await dialog.getByRole('button', { name: 'Send quote', exact: true }).click()
        const sent = await sendResponse
        expect(sent.status()).toBe(200)
        expect(((await sent.json()) as { linkTarget?: string }).linkTarget).toBe('portal')
        await expect(page.getByText(PORTAL_QUOTE_UI.sentViaPortalFlash), 'the flash names the portal').toBeVisible()
      })
    } finally {
      await cleanupPortalFixtures(request, adminToken, registry)
    }
  })
})
