import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { getTokenScope } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  createNotificationFixture,
  dismissNotificationIfExists,
  listNotifications,
} from '@open-mercato/core/helpers/integration/notificationsFixtures'

export const integrationMeta = { dependsOnModules: ['checkout', 'notifications'] }

test('Enter dismisses a checkout attention notice without activating its order link', async ({ request, page, baseURL }) => {
  const adminToken = await getAuthToken(request, 'admin')
  const { tenantId, organizationId } = getTokenScope(adminToken)
  const stamp = randomUUID()
  const type = 'checkout.session.attentionRequired'
  const title = `QA checkout attention ${stamp}`
  const email = `checkout-attention-${stamp}@example.com`
  const password = `Checkout-7-${stamp}!`
  let roleId: string | null = null
  let userId: string | null = null
  let actorToken: string | null = null
  let notificationId: string | null = null

  try {
    roleId = await createRoleFixture(request, adminToken, { name: `checkout-attention-${stamp}`, tenantId })
    await setRoleAclFeatures(request, adminToken, {
      roleId,
      features: ['notifications.view', 'notifications.create', 'dashboards.view', 'checkout.sessions.view'],
      organizations: [organizationId],
    })
    userId = await createUserFixture(request, adminToken, { email, password, organizationId, roles: [roleId] })
    actorToken = await getAuthToken(request, email, password)
    notificationId = await createNotificationFixture(request, adminToken, {
      recipientUserId: userId,
      type,
      title,
      body: `Checkout attempt ${stamp} needs attention`,
      severity: 'warning',
      linkHref: `/backend?checkoutAttention=${stamp}`,
      channels: ['in_app'],
      actions: [],
    })
    await setAuthSessionCookies(page, actorToken, { baseUrl: baseURL, locale: 'en' })
    await page.goto('/backend', { waitUntil: 'domcontentloaded' })
    await expect(page.getByTestId('backend-chrome-ready')).toHaveAttribute('data-ready', 'true')
    const beforeUrl = page.url()
    await page.getByRole('button', { name: /unread notifications/ }).click()
    const panel = page.getByRole('dialog', { name: 'Notifications', exact: true })
    const row = panel.getByRole('button', { name: new RegExp(`^${title}`) })
    await expect(row).toBeVisible()
    await row.getByRole('button', { name: 'Dismiss', exact: true }).focus()

    await page.keyboard.press('Enter')

    await expect(row).not.toBeVisible()
    await expect(page).toHaveURL(beforeUrl)
    await expect.poll(async () => {
      const { items } = await listNotifications(request, actorToken!, { type, status: 'dismissed' })
      return items.some((item) => item.id === notificationId)
    }).toBe(true)
  } finally {
    await dismissNotificationIfExists(request, actorToken, notificationId)
    await deleteUserIfExists(request, adminToken, userId)
    await deleteRoleIfExists(request, adminToken, roleId)
  }
})
