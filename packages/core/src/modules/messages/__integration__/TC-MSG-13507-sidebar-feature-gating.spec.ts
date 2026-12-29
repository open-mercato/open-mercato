import { randomUUID } from 'node:crypto'
import { expect, test as base, type Page } from '@playwright/test'
import { apiRequest, getAuthToken, postForm } from '@open-mercato/core/helpers/integration/api'
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import {
  deleteChannelIfExists,
  isChannelSeedingAvailable,
  purgeSeededInboundMessage,
  seedConnectedChannel,
  seedInboundMessage,
} from '@open-mercato/core/helpers/integration/communicationChannelsFixtures'
import { expectId } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = { dependsOnModules: ['messages', 'communication_channels'] }

const password = 'MsgFeatureGate1!'
const baseReaderFeatures = ['messages.view', 'communication_channels.view', 'communication_channels.connect_user_channel']

type Scope = { tenantId: string; organizationId: string }
type Actor = { id: string; email: string; token: string; roleId: string; scope: Scope }
type SeededMessage = Awaited<ReturnType<typeof seedInboundMessage>>

const test = base.extend<{
  fixtures: {
    createScope: () => Promise<Scope>
    createActor: (scope: Scope, label: string, features: string[]) => Promise<Actor>
    seedChannelAndMessage: (actor: Actor) => Promise<{ channelId: string; seeded: SeededMessage }>
  }
}>({
  fixtures: async ({ request }, provideFixture) => {
    const adminToken = await getAuthToken(request, 'superadmin')
    test.skip(!await isChannelSeedingAvailable(request, adminToken), 'Channel test seeding is disabled.')

    const scopes: Array<Partial<Scope>> = []
    const roleIds: string[] = []
    const userIds: string[] = []
    const channels: Array<{ channelId: string; token: string; messages: SeededMessage[] }> = []
    const runId = randomUUID().slice(0, 8)

    try {
      await provideFixture({
        createScope: async () => {
          const response = await apiRequest(request, 'POST', '/api/directory/tenants', {
            token: adminToken,
            data: { name: `Msg sidebar gate ${runId} ${scopes.length}` },
          })
          expect(response.status(), 'Create disposable tenant').toBe(201)
          const tenantId = expectId((await response.json()).id, 'Tenant creation returns its id')
          const created: Partial<Scope> = { tenantId }
          scopes.push(created)
          const organizationId = await createOrganizationFixture(request, adminToken, {
            tenantId,
            name: `Msg sidebar gate org ${runId}`,
          })
          created.organizationId = organizationId
          return { tenantId, organizationId }
        },
        createActor: async (scope, label, features) => {
          const roleId = await createRoleFixture(request, adminToken, {
            name: `msg-13507-${label}-${runId}`,
            tenantId: scope.tenantId,
          })
          roleIds.push(roleId)
          await setRoleAclFeatures(request, adminToken, {
            roleId,
            features,
            organizations: [scope.organizationId],
          })
          const email = `qa-13507-${label}-${runId}@example.invalid`
          const id = await createUserFixture(request, adminToken, {
            email,
            password,
            name: `Sidebar Gate ${label}`,
            organizationId: scope.organizationId,
            roles: [roleId],
          })
          userIds.push(id)
          const token = await getAuthToken(request, email, password)
          return { id, email, token, roleId, scope }
        },
        seedChannelAndMessage: async (actor) => {
          const channelId = await seedConnectedChannel(request, actor.token)
          const record = { channelId, token: actor.token, messages: [] as SeededMessage[] }
          channels.push(record)
          const seeded = await seedInboundMessage(request, actor.token, {
            channelId,
            subject: `Sidebar gate fixture ${runId}`,
            bodyText: 'Verifies sidebar feature gating via backend chrome grants.',
            messageThreadId: randomUUID(),
            createThreadMapping: true,
          })
          record.messages.push(seeded)
          return { channelId, seeded }
        },
      })
    } finally {
      for (const { channelId, token, messages } of channels) {
        for (const seeded of messages) await purgeSeededInboundMessage(request, token, channelId, seeded)
        await deleteChannelIfExists(request, token, channelId)
      }
      await Promise.all(userIds.map((id) => deleteUserIfExists(request, adminToken, id)))
      await Promise.all(roleIds.map((id) => deleteRoleIfExists(request, adminToken, id)))
      const tenantCleanup = await Promise.allSettled(scopes.map(async ({ tenantId, organizationId }) => {
        await deleteOrganizationIfExists(request, adminToken, organizationId ?? null)
        if (tenantId) {
          const response = await apiRequest(request, 'DELETE', `/api/directory/tenants?id=${tenantId}`, { token: adminToken })
          expect(response.status(), 'Delete disposable tenant').toBe(200)
        }
      }))
      for (const result of tenantCleanup) {
        if (result.status === 'rejected') throw result.reason
      }
    }
  },
})

async function loginAs(page: Page, actor: Actor) {
  const response = await postForm(page.request, '/api/auth/login', { email: actor.email, password })
  expect(response.status()).toBe(200)
}

function trackFeatureCheckRequests(page: Page) {
  const calls: string[] = []
  page.on('request', (req) => {
    const pathname = new URL(req.url()).pathname
    if (pathname === '/api/auth/feature-check') {
      calls.push(`${req.method()} ${pathname}`)
    }
  })
  return calls
}

test.describe('TC-MSG-13507: Message detail sidebar feature gating without reverse module coupling', () => {
  test('renders interactive reassignment control for permitted actors and read-only view for non-assigners without /api/auth/feature-check', async ({
    page,
    browser,
    baseURL,
    fixtures,
  }) => {
    const scope = await fixtures.createScope()
    const assigner = await fixtures.createActor(scope, 'assigner', [
      ...baseReaderFeatures,
      'communication_channels.assign',
    ])
    const wildcardAssigner = await fixtures.createActor(scope, 'wildcard', [
      'messages.view',
      'communication_channels.*',
    ])
    const readerOnly = await fixtures.createActor(scope, 'reader', baseReaderFeatures)

    const { seeded: assignerMsg } = await fixtures.seedChannelAndMessage(assigner)
    const { seeded: wildcardMsg } = await fixtures.seedChannelAndMessage(wildcardAssigner)
    const { seeded: readerMsg } = await fixtures.seedChannelAndMessage(readerOnly)

    // 1. Direct grant (`communication_channels.assign`) -> combobox visible, zero feature-check calls.
    await loginAs(page, assigner)
    const assignerFeatureChecks = trackFeatureCheckRequests(page)
    await page.goto(`/backend/messages/${assignerMsg.messageId}`)
    const assignerSidebar = page.getByRole('complementary', { name: 'Channel info' })
    await expect(assignerSidebar).toBeVisible({ timeout: 20_000 })
    await expect(assignerSidebar.getByRole('combobox', { name: 'Assigned to' })).toBeVisible()
    expect(assignerFeatureChecks).toEqual([])

    // 2. Wildcard grant (`communication_channels.*`) -> combobox visible, zero feature-check calls.
    const wildcardPage = await browser.newPage({ baseURL })
    try {
      await loginAs(wildcardPage, wildcardAssigner)
      const wildcardFeatureChecks = trackFeatureCheckRequests(wildcardPage)
      await wildcardPage.goto(`/backend/messages/${wildcardMsg.messageId}`)
      const wildcardSidebar = wildcardPage.getByRole('complementary', { name: 'Channel info' })
      await expect(wildcardSidebar).toBeVisible({ timeout: 20_000 })
      await expect(wildcardSidebar.getByRole('combobox', { name: 'Assigned to' })).toBeVisible()
      expect(wildcardFeatureChecks).toEqual([])
    } finally {
      await wildcardPage.close()
    }

    // 3. No `communication_channels.assign` -> read-only sidebar text, zero combobox, zero feature-check calls.
    const readerPage = await browser.newPage({ baseURL })
    try {
      await loginAs(readerPage, readerOnly)
      const readerFeatureChecks = trackFeatureCheckRequests(readerPage)
      await readerPage.goto(`/backend/messages/${readerMsg.messageId}`)
      const readerSidebar = readerPage.getByRole('complementary', { name: 'Channel info' })
      await expect(readerSidebar).toBeVisible({ timeout: 20_000 })
      await expect(readerSidebar.getByText('Unassigned', { exact: true })).toBeVisible()
      await expect(readerSidebar.getByRole('combobox', { name: 'Assigned to' })).toHaveCount(0)
      expect(readerFeatureChecks).toEqual([])
    } finally {
      await readerPage.close()
    }
  })

  test('serves compose sender options through the messages-owned endpoint with channel feature enforcement', async ({
    request,
    fixtures,
  }) => {
    const scope = await fixtures.createScope()
    const withChannels = await fixtures.createActor(scope, 'composer-channels', [
      'messages.view',
      'messages.compose',
      'communication_channels.connect_user_channel',
    ])
    const withoutChannels = await fixtures.createActor(scope, 'composer-only', [
      'messages.view',
      'messages.compose',
    ])

    const { channelId } = await fixtures.seedChannelAndMessage(withChannels)

    const allowedRes = await apiRequest(request, 'GET', '/api/messages/sender-options', {
      token: withChannels.token,
    })
    expect(allowedRes.status()).toBe(200)
    const allowedBody = (await allowedRes.json()) as { items?: Array<{ id: string }> }
    expect(allowedBody.items?.some((item) => item.id === channelId)).toBe(true)

    const restrictedRes = await apiRequest(request, 'GET', '/api/messages/sender-options', {
      token: withoutChannels.token,
    })
    expect(restrictedRes.status()).toBe(200)
    await expect(restrictedRes.json()).resolves.toEqual({ items: [] })
  })
})
