import { randomUUID } from 'node:crypto'
import { expect, test as base, type Response } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createOrganizationFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createMultiOrgAdmin } from '@open-mercato/core/helpers/integration/scopedActorFixtures'
import {
  parseScopeSelectionCookie,
  SELECTED_ORGANIZATION_COOKIE,
  SELECTED_TENANT_COOKIE,
} from '@open-mercato/shared/lib/scope/cookies'
import { notificationMessages } from './helpers/keyboardFixtures'

export const integrationMeta = { dependsOnModules: ['dashboards'] }

const features = ['notifications.view', 'dashboards.view']
const markAllPath = '/api/notifications/mark-all-read'
const unreadCountPath = '/api/notifications/unread-count'
const organizationSwitcherPath = '/api/directory/organization-switcher'
const foreignTenantPath = '/api/directory/tenants'

type FixtureNotification = {
  id: string
  title: string
  tenant_id: string
  organization_id: string | null
  recipient_user_id: string
  channels: string[]
}

type NotificationState = Omit<FixtureNotification, 'title'> & {
  status: string
  read_at: Date | null
}

type BellScope = {
  openSession: (locale: 'en' | 'pl') => Promise<void>
  switcherOrgId: string
  switcherOrgName: string
  selectedOrgId: string | null
  visible: FixtureNotification[]
  hidden: FixtureNotification[]
  readState: () => Promise<NotificationState[]>
}

const test = base.extend<{ selected: boolean; bellScope: BellScope }>({
  selected: [true, { option: true }],
  bellScope: async ({ request, page, selected }, provide) => {
    const rootToken = await getAuthToken(request, 'superadmin')
    const stamp = randomUUID()
    const type = `qa.notifications.bell-scope.${stamp}`
    const actor = await createMultiOrgAdmin(request, { features, label: 'notification-bell' })
    let childOrgId: string | null = null
    let siblingOrgId: string | null = null
    let recipientId: string | null = null
    let foreignTenantId: string | null = null
    let foreignOrgId: string | null = null
    let foreignRecipientId: string | null = null
    try {
      const parentOrgId = expectId(actor.otherOrgId, 'the actor needs a parent organization to select')
      const childOrgName = `QA bell child ${stamp}`
      childOrgId = await createOrganizationFixture(request, rootToken, {
        name: childOrgName, tenantId: actor.tenantId, parentId: parentOrgId,
      })
      siblingOrgId = await createOrganizationFixture(request, rootToken, {
        name: `QA bell sibling ${stamp}`, tenantId: actor.tenantId,
      })
      await setRoleAclFeatures(request, rootToken, {
        roleId: actor.roleId,
        features,
        organizations: selected ? [parentOrgId, siblingOrgId] : [childOrgId],
      })
      recipientId = await createUserFixture(request, rootToken, {
        email: `qa-bell-other-${stamp}@example.invalid`,
        password: actor.password,
        organizationId: childOrgId,
        roles: [actor.roleId],
      })
      const foreignTenant = await apiRequest(request, 'POST', foreignTenantPath, {
        token: rootToken, data: { name: `QA bell other tenant ${stamp}` },
      })
      expect(foreignTenant.status()).toBe(201)
      foreignTenantId = expectId((await readJsonSafe<{ id?: string }>(foreignTenant))?.id, 'other tenant fixture')
      foreignOrgId = await createOrganizationFixture(request, rootToken, {
        name: `QA bell other tenant organization ${stamp}`, tenantId: foreignTenantId,
      })
      foreignRecipientId = await createUserFixture(request, rootToken, {
        email: `qa-bell-foreign-${stamp}@example.invalid`,
        password: actor.password,
        organizationId: foreignOrgId,
        roles: [],
      })

      const seedNotification = async (
        label: string,
        organizationId: string | null,
        recipientUserId = actor.userId,
        tenantId = actor.tenantId,
        channel = 'in_app',
      ) => {
        const id = randomUUID()
        const title = `Bell scope ${label} ${stamp}`
        await withClient((client) => client.query(
          `insert into notifications
            (id, recipient_user_id, type, title, severity, status, channels, tenant_id, organization_id, created_at)
           values ($1, $2, $3, $4, 'info', 'unread', $5::jsonb, $6, $7, now())`,
          [id, recipientUserId, type, title, JSON.stringify([channel]), tenantId, organizationId],
        ))
        return {
          id,
          title,
          tenant_id: tenantId,
          organization_id: organizationId,
          recipient_user_id: recipientUserId,
          channels: [channel],
        }
      }

      const parent = await seedNotification('parent', parentOrgId)
      const child = await seedNotification('child', childOrgId)
      const tenantWide = await seedNotification('tenant-wide', null)
      const visible = selected ? [parent, child, tenantWide] : [child, tenantWide]
      const hidden = [
        ...(selected ? [] : [parent]),
        await seedNotification('sibling', siblingOrgId),
        await seedNotification('push-only', childOrgId, actor.userId, actor.tenantId, 'push'),
        await seedNotification('other recipient', childOrgId, recipientId),
        await seedNotification('other tenant', foreignOrgId, foreignRecipientId, foreignTenantId),
      ]

      await provide({
        openSession: async (locale) => {
          await actor.openSession(page, { locale })
          if (!selected) await page.context().clearCookies({ name: SELECTED_ORGANIZATION_COOKIE })
        },
        switcherOrgId: selected ? parentOrgId : childOrgId,
        switcherOrgName: childOrgName,
        selectedOrgId: selected ? parentOrgId : null,
        visible,
        hidden,
        readState: async () => withClient(async (client) => (await client.query<NotificationState>(
          `select id, tenant_id, organization_id, recipient_user_id, channels, status, read_at
           from notifications where type = $1 order by id`,
          [type],
        )).rows),
      })
    } finally {
      try {
        await withClient((client) => client.query('delete from notifications where type = $1', [type]))
      } finally {
        await deleteUserIfExists(request, rootToken, recipientId)
        await deleteOrganizationIfExists(request, rootToken, childOrgId)
        await deleteOrganizationIfExists(request, rootToken, siblingOrgId)
        await actor.cleanup()
        if (foreignTenantId) {
          const headers = { Cookie: `${SELECTED_TENANT_COOKIE}=${foreignTenantId}; ${SELECTED_ORGANIZATION_COOKIE}=${foreignOrgId ?? ''}` }
          for (const [path, id] of [
            ['/api/auth/users', foreignRecipientId],
            ['/api/directory/organizations', foreignOrgId],
            [foreignTenantPath, foreignTenantId],
          ]) {
            if (!id) continue
            const response = await apiRequest(request, 'DELETE', `${path}?id=${id}`, { token: rootToken, headers })
            expect([200, 404], `clean up ${path} fixture`).toContain(response.status())
          }
        }
      }
    }
  },
})

function isResponseFor(response: Response, method: string, pathname: string): boolean {
  return new URL(response.url()).pathname === pathname && response.request().method() === method
}

for (const { locale, selected } of [
  { locale: 'en', selected: true },
  { locale: 'pl', selected: false },
] as const) {
  test.describe(`TC-NOTIF-032: ${locale} bell with ${selected ? 'a selected parent' : 'restricted scope and no selection'}`, () => {
    test.use({ selected })

    test('bulk mark read updates only the unread notifications visible in the bell', async ({ page, bellScope }) => {
      const { visible, hidden } = bellScope
      const before = await bellScope.readState()
      expect(before).toEqual(expect.arrayContaining([...visible, ...hidden].map((fixture) => ({
        id: fixture.id,
        tenant_id: fixture.tenant_id,
        organization_id: fixture.organization_id,
        recipient_user_id: fixture.recipient_user_id,
        channels: fixture.channels,
        status: 'unread',
        read_at: null,
      }))))
      expect(before).toHaveLength(visible.length + hidden.length)

      await page.setViewportSize({ width: 375, height: 812 })
      await bellScope.openSession(locale)
      // When no organization is selected on initial load, OrganizationSwitcher persists the first
      // accessible org, triggering a backend-chrome refresh and a second switcher load. Wait for
      // that second load to commit before clearing the cookie so it cannot rewrite it mid-test.
      const switcherSettled = !selected
        ? page.waitForResponse(async (response) => {
            if (!isResponseFor(response, 'GET', organizationSwitcherPath) || !response.ok()) return false
            const cookie = await response.request().headerValue('cookie')
            return parseScopeSelectionCookie(cookie, SELECTED_ORGANIZATION_COOKIE) === bellScope.switcherOrgId
          })
        : null
      switcherSettled?.catch(() => undefined)
      await page.goto('/backend', { waitUntil: 'domcontentloaded' })
      await expect(page.getByTestId('backend-chrome-ready')).toHaveAttribute('data-ready', 'true')

      const messages = notificationMessages[locale]
      const unreadLabel = messages['notifications.badge.unread'].replace('{count}', String(visible.length))
      const unreadBell = page.getByRole('button', { name: unreadLabel, exact: true })
      const zeroBell = page.getByRole('button', { name: messages['notifications.title'], exact: true })
      if (switcherSettled) {
        await switcherSettled
        await expect(page.getByRole('button', { name: bellScope.switcherOrgName })).toBeVisible()
        await page.context().clearCookies({ name: SELECTED_ORGANIZATION_COOKIE })
      }
      await unreadBell.click()
      const panel = page.getByRole('dialog', { name: messages['notifications.title'], exact: true })
      const markAll = panel.getByRole('button', { name: messages['notifications.markAllRead'], exact: true })
      const close = panel.getByRole('button', { name: messages['notifications.close'], exact: true })
      for (const { title } of visible) await expect(panel.getByText(title, { exact: true })).toBeVisible()
      for (const { title } of hidden) await expect(panel.getByText(title, { exact: true })).toHaveCount(0)

      let refuseMarkAll = true
      await page.route(`**${markAllPath}`, (route) => {
        if (refuseMarkAll && route.request().method() === 'PUT') {
          refuseMarkAll = false
          return route.fulfill({
            status: 403,
            json: { error: 'Controlled mutation refusal' },
          })
        }
        return route.continue()
      })
      const [refused] = await Promise.all([
        page.waitForResponse((response) => isResponseFor(response, 'PUT', markAllPath)),
        markAll.click(),
      ])
      expect(refused.status()).toBe(403)
      await expect(panel.getByRole('alert')).toHaveText(messages['notifications.error.markAllRead'])
      await expect(markAll).toBeEnabled()
      expect(await bellScope.readState()).toEqual(before)
      await close.click()
      await unreadBell.click()

      const [response] = await Promise.all([
        page.waitForResponse((result) => isResponseFor(result, 'PUT', markAllPath)),
        markAll.click(),
      ])
      expect(response.status()).toBe(200)
      const requestCookies = await response.request().headerValue('cookie')
      expect(parseScopeSelectionCookie(requestCookies, SELECTED_ORGANIZATION_COOKIE)).toBe(bellScope.selectedOrgId)
      expect(await response.json()).toMatchObject({ ok: true, count: visible.length })
      await expect(panel.getByRole('alert')).toHaveCount(0)
      await expect(markAll).toHaveCount(0)
      await close.click()
      await expect(zeroBell).toBeVisible()
      await expect(unreadBell).toHaveCount(0)

      const [count] = await Promise.all([
        page.waitForResponse((result) => isResponseFor(result, 'GET', unreadCountPath)),
        page.reload({ waitUntil: 'domcontentloaded' }),
      ])
      expect(count.status()).toBe(200)
      expect(await count.json()).toMatchObject({ unreadCount: 0 })
      await expect(zeroBell).toBeVisible()
      await expect(unreadBell).toHaveCount(0)
      expect(await bellScope.readState()).toEqual(before.map((row) =>
        visible.some(({ id }) => id === row.id)
          ? { ...row, status: 'read', read_at: expect.any(Date) }
          : row,
      ))
    })
  })
}
