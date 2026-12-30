import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  dismissNotificationIfExists,
  listNotifications,
} from '@open-mercato/core/helpers/integration/notificationsFixtures'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'
import {
  createCustomerData,
  createFixedTemplateInput,
  createLinkFixture,
  deleteCheckoutEntityIfExists,
  submitPayLink,
} from './helpers/fixtures'

async function waitForTransactionNotification(
  request: Parameters<typeof listNotifications>[0],
  token: string,
  transactionId: string,
): Promise<Record<string, unknown>> {
  let matched: Record<string, unknown> | undefined
  await expect
    .poll(
      async () => {
        await drainIntegrationQueue('events')
        const { items } = await listNotifications(request, token, {
          type: 'checkout.transaction.completed',
          pageSize: 50,
        })
        matched = items.find((item) => item.sourceEntityId === transactionId)
        return Boolean(matched)
      },
      { timeout: 30_000, intervals: [250, 500, 1000] },
    )
    .toBe(true)
  return matched!
}

test.describe('TC-CHKT-14999: Payment completed notification shows payer name and formatted currency decimals', () => {
  test('renders payer name and 2-decimal USD amount for PII staff, hides PII for view-only staff, and handles anonymous pay links', async ({ page, request, baseURL }) => {
    test.setTimeout(90_000)

    let superadminToken: string | null = null
    let adminToken: string | null = null
    let viewerToken: string | null = null
    let roleId: string | null = null
    let userId: string | null = null
    let namedLinkId: string | null = null
    let anonymousLinkId: string | null = null
    const adminNotificationIds: string[] = []
    const viewerNotificationIds: string[] = []

    try {
      superadminToken = await getAuthToken(request, 'superadmin')
      adminToken = await getAuthToken(request, 'admin')
      const { organizationId } = getTokenContext(adminToken)

      const suffix = randomUUID().slice(0, 8)
      const firstName = `Anna${suffix}`
      const lastName = 'Test'
      const expectedCustomerName = `${firstName} ${lastName}`

      roleId = await createRoleFixture(request, superadminToken, { name: `checkout-notif-nopii-${suffix}` })
      await setRoleAclFeatures(request, superadminToken, {
        roleId,
        features: ['checkout.view'],
      })

      const viewerEmail = `checkout-notif-nopii-${suffix}@example.test`
      const viewerPassword = `Test-${randomUUID()}!`
      userId = await createUserFixture(request, superadminToken, {
        email: viewerEmail,
        password: viewerPassword,
        organizationId,
        roles: [roleId],
      })
      viewerToken = await getAuthToken(request, viewerEmail, viewerPassword)

      // 1. Named payment with 15.5 USD (verifies trailing zero formatting -> 15.50 USD and payer name)
      const namedLink = await createLinkFixture(
        request,
        adminToken,
        createFixedTemplateInput({
          status: 'active',
          fixedPriceAmount: 15.5,
          fixedPriceCurrencyCode: 'USD',
          fixedPriceOriginalAmount: null,
          collectCustomerDetails: true,
        }),
      )
      namedLinkId = namedLink.id

      const namedSubmit = await submitPayLink(request, namedLink.slug, {
        customerData: createCustomerData({
          firstName,
          lastName,
          email: `anna.${suffix}@example.test`,
        }),
        acceptedLegalConsents: {},
        amount: 15.5,
      })
      expect(namedSubmit.status()).toBe(201)
      const namedBody = await readJsonSafe<{ transactionId?: string }>(namedSubmit)
      const namedTransactionId = namedBody?.transactionId
      expect(typeof namedTransactionId).toBe('string')

      const adminNamedNotif = await waitForTransactionNotification(request, adminToken, namedTransactionId!)
      if (typeof adminNamedNotif.id === 'string') adminNotificationIds.push(adminNamedNotif.id)
      expect(adminNamedNotif.bodyKey).toBe('checkout.notifications.transaction.completed.body')
      expect(adminNamedNotif.bodyVariables).toEqual({
        customerName: expectedCustomerName,
        amount: '15.50',
        currency: 'USD',
      })

      const viewerNamedNotif = await waitForTransactionNotification(request, viewerToken, namedTransactionId!)
      if (typeof viewerNamedNotif.id === 'string') viewerNotificationIds.push(viewerNamedNotif.id)
      expect(viewerNamedNotif.bodyKey).toBe('checkout.notifications.transaction.completed.bodyAnonymous')
      expect(viewerNamedNotif.bodyVariables).toEqual({
        amount: '15.50',
        currency: 'USD',
      })
      expect(JSON.stringify(viewerNamedNotif)).not.toContain(firstName)

      // 1b. Grant checkout.viewPii to viewer -> same existing notification immediately resolves payer name;
      // revoke checkout.viewPii -> same notification immediately reverts to anonymous copy (no stored/cached PII).
      await setRoleAclFeatures(request, superadminToken, {
        roleId,
        features: ['checkout.view', 'checkout.viewPii'],
      })
      await expect
        .poll(
          async () => {
            const { items } = await listNotifications(request, viewerToken!, {
              type: 'checkout.transaction.completed',
              pageSize: 50,
            })
            return items.find((item) => item.sourceEntityId === namedTransactionId)?.bodyVariables
          },
          { timeout: 10_000, intervals: [250, 500] },
        )
        .toEqual({
          customerName: expectedCustomerName,
          amount: '15.50',
          currency: 'USD',
        })

      await setRoleAclFeatures(request, superadminToken, {
        roleId,
        features: ['checkout.view'],
      })
      await expect
        .poll(
          async () => {
            const { items } = await listNotifications(request, viewerToken!, {
              type: 'checkout.transaction.completed',
              pageSize: 50,
            })
            const item = items.find((entry) => entry.sourceEntityId === namedTransactionId)
            return item ? { bodyKey: item.bodyKey, bodyVariables: item.bodyVariables } : null
          },
          { timeout: 10_000, intervals: [250, 500] },
        )
        .toEqual({
          bodyKey: 'checkout.notifications.transaction.completed.bodyAnonymous',
          bodyVariables: {
            amount: '15.50',
            currency: 'USD',
          },
        })

      // 2. Anonymous pay link (collectCustomerDetails: false) with 25.5 USD
      const anonymousLink = await createLinkFixture(
        request,
        adminToken,
        createFixedTemplateInput({
          status: 'active',
          fixedPriceAmount: 25.5,
          fixedPriceCurrencyCode: 'USD',
          fixedPriceOriginalAmount: null,
          collectCustomerDetails: false,
        }),
      )
      anonymousLinkId = anonymousLink.id

      const anonymousSubmit = await submitPayLink(request, anonymousLink.slug, {
        customerData: {},
        acceptedLegalConsents: {},
        amount: 25.5,
      })
      expect(anonymousSubmit.status()).toBe(201)
      const anonymousBody = await readJsonSafe<{ transactionId?: string }>(anonymousSubmit)
      const anonymousTransactionId = anonymousBody?.transactionId
      expect(typeof anonymousTransactionId).toBe('string')

      const adminAnonymousNotif = await waitForTransactionNotification(request, adminToken, anonymousTransactionId!)
      if (typeof adminAnonymousNotif.id === 'string') adminNotificationIds.push(adminAnonymousNotif.id)
      expect(adminAnonymousNotif.bodyKey).toBe('checkout.notifications.transaction.completed.bodyAnonymous')
      expect(adminAnonymousNotif.bodyVariables).toEqual({
        amount: '25.50',
        currency: 'USD',
      })

      const viewerAnonymousNotif = await waitForTransactionNotification(request, viewerToken, anonymousTransactionId!)
      if (typeof viewerAnonymousNotif.id === 'string') viewerNotificationIds.push(viewerAnonymousNotif.id)

      // 3. Verify rendered UI on /backend/notifications (EN + PL) and topbar notification bell drawer
      await login(page, 'admin')
      await page.context().addCookies([{ name: 'locale', value: 'en', url: baseURL! }])
      await page.goto('/backend/notifications')

      const notificationsDialog = page.getByRole('dialog', { name: /notifications/i })
      await expect(notificationsDialog).toBeVisible()
      await expect(notificationsDialog.getByText(`${expectedCustomerName} paid 15.50 USD.`)).toBeVisible()
      await expect(notificationsDialog.getByText('A customer paid 25.50 USD.')).toBeVisible()
      await expect(notificationsDialog.getByText('{customerName}')).toHaveCount(0)

      // Also verify topbar notification bell (custom CheckoutTransactionCompletedRenderer)
      await page.goto('/backend')
      const notificationsButton = page.getByRole('button', { name: /notifications/i })
      await expect(notificationsButton).toBeVisible()
      await notificationsButton.click()
      const bellDialog = page.getByRole('dialog', { name: /notifications/i })
      await expect(bellDialog).toBeVisible()
      await expect(bellDialog.getByText(`${expectedCustomerName} paid 15.50 USD.`)).toBeVisible()
      await expect(bellDialog.getByText('{customerName}')).toHaveCount(0)

      // Switch to Polish locale and verify Polish copy on /backend/notifications
      await page.context().addCookies([{ name: 'locale', value: 'pl', url: baseURL! }])
      await page.goto('/backend/notifications')
      await expect(page.getByText(`${expectedCustomerName} zapłacił(a) 15.50 USD.`)).toBeVisible()
      await expect(page.getByText('Klient zapłacił(a) 25.50 USD.')).toBeVisible()
      await expect(page.getByText('{customerName}')).toHaveCount(0)
    } finally {
      if (baseURL) {
        await page.context().addCookies([{ name: 'locale', value: 'en', url: baseURL }]).catch(() => undefined)
      }
      for (const id of adminNotificationIds) {
        await dismissNotificationIfExists(request, adminToken, id)
      }
      for (const id of viewerNotificationIds) {
        await dismissNotificationIfExists(request, viewerToken, id)
      }
      await deleteCheckoutEntityIfExists(request, adminToken, 'links', namedLinkId)
      await deleteCheckoutEntityIfExists(request, adminToken, 'links', anonymousLinkId)
      await deleteUserIfExists(request, superadminToken, userId)
      await deleteRoleIfExists(request, superadminToken, roleId)
    }
  })
})
