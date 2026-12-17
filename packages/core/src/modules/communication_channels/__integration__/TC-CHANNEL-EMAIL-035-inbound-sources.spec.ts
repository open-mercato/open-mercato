import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  deleteChannelIfExists,
  isChannelSeedingAvailable,
  seedConnectedChannel,
  seedSystemEmailChannel,
} from '@open-mercato/core/helpers/integration/communicationChannelsFixtures'
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { deleteGeneralEntityIfExists, expectId, getTokenContext } from '@open-mercato/core/helpers/integration/generalFixtures'

/**
 * TC-CHANNEL-EMAIL-035 — inbound sources (selected IMAP folders / Gmail labels, #11160).
 *
 * Drives `GET` / `PUT /api/communication_channels/channels/{id}/inbound-sources`
 * against a network-free test-seed mailbox whose adapter lists a fixed set of
 * folders (INBOX, Offers, Invoices, Sent, Archive), plus the profile dialog.
 * Provider behaviour (IMAP STATUS cursors, Gmail labelAdded history, SENT/DRAFT
 * skipping, push re-registration) needs a live mailbox and is covered by the
 * adapter unit tests and the manual scenario
 * `.ai/qa/scenarios/TC-CHANNEL-EMAIL-035-inbound-sources.md`.
 */

const LOCK_HEADER = 'x-om-ext-optimistic-lock-expected-updated-at'

type SourcesView = {
  supported: boolean
  inboundSources: string[] | null
  effectiveSources: string[]
  version: string | null
  available: Array<{ id: string; selectable: boolean; unselectableReason?: string }>
  missing: string[]
}

function sourcesPath(channelId: string): string {
  return `/api/communication_channels/channels/${encodeURIComponent(channelId)}/inbound-sources`
}

async function readSources(request: APIRequestContext, token: string, channelId: string): Promise<SourcesView> {
  const response = await apiRequest(request, 'GET', sourcesPath(channelId), { token })
  expect(response.status(), 'GET inbound-sources should return 200').toBe(200)
  const body = await readJsonSafe<SourcesView>(response)
  if (!body) throw new Error('[internal] inbound-sources response was empty')
  return body
}

async function putSources(
  request: APIRequestContext,
  token: string,
  channelId: string,
  inboundSources: unknown,
  version?: string | null,
) {
  return apiRequest(request, 'PUT', sourcesPath(channelId), {
    token,
    data: { inboundSources },
    ...(version ? { headers: { [LOCK_HEADER]: version } } : {}),
  })
}

test.describe('TC-CHANNEL-EMAIL-035: channel inbound sources', () => {
  test('rejects unauthenticated and malformed requests', async ({ request }) => {
    const fakeId = '00000000-0000-4000-8000-000000000035'
    expect((await apiRequest(request, 'GET', sourcesPath(fakeId), { token: '' })).status()).toBe(401)
    expect((await apiRequest(request, 'PUT', sourcesPath(fakeId), { token: '', data: { inboundSources: ['Offers'] } })).status()).toBe(401)
    const token = await getAuthToken(request, 'admin')
    expect((await apiRequest(request, 'GET', sourcesPath('not-a-uuid'), { token })).status()).toBe(400)
    expect((await apiRequest(request, 'GET', sourcesPath(fakeId), { token })).status()).toBe(404)
    expect((await putSources(request, token, fakeId, ['Offers'])).status()).toBe(404)
  })

  test('validates, stores, versions and restores the selection', async ({ request }) => {
    const stamp = Date.now()
    let token: string | null = null
    let channelId: string | null = null
    try {
      token = await getAuthToken(request, 'admin')
      test.skip(!(await isChannelSeedingAvailable(request, token)), 'OM_ENABLE_TEST_CHANNEL_SEEDING is not enabled.')
      channelId = await seedConnectedChannel(request, token, {
        displayName: `Inbound sources ${stamp}`,
        externalIdentifier: `inbound-sources-${stamp}@example.com`,
      })

      const initial = await readSources(request, token, channelId)
      expect(initial.supported).toBe(true)
      expect(initial.inboundSources).toBeNull()
      expect(initial.effectiveSources).toEqual(['INBOX'])
      expect(initial.available.find((option) => option.id === 'Sent')).toMatchObject({ selectable: false, unselectableReason: 'not_inbound' })
      expect(initial.version).toBeTruthy()

      const listResponse = await apiRequest(request, 'GET', '/api/communication_channels/me/channels', { token })
      const listBody = await readJsonSafe<{ items?: Array<Record<string, unknown>> }>(listResponse)
      const row = listBody?.items?.find((item) => item.id === channelId)
      expect(row).toMatchObject({ inboundSources: null, supportsInboundSources: true, inboundSourcesVersion: initial.version })

      expect((await putSources(request, token, channelId, [])).status()).toBe(422)
      const tooMany = Array.from({ length: 21 }, (_, index) => `Folder ${index}`)
      expect((await putSources(request, token, channelId, tooMany)).status()).toBe(422)
      const unknown = await putSources(request, token, channelId, ['Offers', 'Nope'])
      expect(unknown.status()).toBe(422)
      expect((await readJsonSafe<{ codes?: Record<string, string> }>(unknown))?.codes).toEqual({ 'inboundSources.1': 'unknown_source' })
      const outbound = await putSources(request, token, channelId, ['Sent'])
      expect(outbound.status()).toBe(422)
      expect((await readJsonSafe<{ codes?: Record<string, string> }>(outbound))?.codes).toEqual({ 'inboundSources.0': 'not_inbound' })

      const saved = await putSources(request, token, channelId, ['Offers', 'inbox'], initial.version)
      expect(saved.status()).toBe(200)
      const savedBody = await readJsonSafe<{ inboundSources: string[]; version: string }>(saved)
      expect(savedBody?.inboundSources).toEqual(['Offers', 'INBOX'])
      expect(savedBody?.version).not.toBe(initial.version)
      expect((await readSources(request, token, channelId)).inboundSources).toEqual(['Offers', 'INBOX'])

      const stale = await putSources(request, token, channelId, ['Invoices'], initial.version)
      expect(stale.status()).toBe(409)

      const visibility = await apiRequest(request, 'PUT', `/api/communication_channels/channels/${channelId}/visibility`, {
        token,
        data: { visibility: 'shared' },
      })
      expect(visibility.status(), 'an unrelated channel write should succeed').toBe(200)
      const afterUnrelatedWrite = await putSources(request, token, channelId, ['Invoices'], savedBody?.version)
      expect(afterUnrelatedWrite.status(), 'a write that moves updated_at must not conflict with the setting').toBe(200)

      const restored = await putSources(request, token, channelId, ['INBOX'])
      expect(restored.status()).toBe(200)
      expect((await readJsonSafe<{ inboundSources: unknown }>(restored))?.inboundSources).toBeNull()
      expect((await readSources(request, token, channelId)).inboundSources).toBeNull()
    } finally {
      await deleteChannelIfExists(request, token, channelId)
    }
  })

  test('hides another user’s personal channel and rejects providers without the capability', async ({ request }) => {
    const stamp = Date.now()
    let token: string | null = null
    let channelId: string | null = null
    let chatChannelId: string | null = null
    try {
      token = await getAuthToken(request, 'admin')
      test.skip(!(await isChannelSeedingAvailable(request, token)), 'OM_ENABLE_TEST_CHANNEL_SEEDING is not enabled.')
      channelId = await seedConnectedChannel(request, token, {
        displayName: `Owner mailbox ${stamp}`,
        externalIdentifier: `owner-${stamp}@example.com`,
      })
      const otherToken = await getAuthToken(request, 'employee')
      expect((await apiRequest(request, 'GET', sourcesPath(channelId), { token: otherToken })).status()).toBe(404)
      expect((await putSources(request, otherToken, channelId, ['Offers'])).status()).toBe(404)
      expect((await readSources(request, token, channelId)).inboundSources).toBeNull()

      chatChannelId = await seedConnectedChannel(request, token, {
        displayName: `Chat ${stamp}`,
        providerFlavor: 'chat',
      })
      expect((await readSources(request, token, chatChannelId)).supported).toBe(false)
      const unsupported = await putSources(request, token, chatChannelId, ['Offers'])
      expect(unsupported.status()).toBe(400)
      expect((await readJsonSafe<{ code?: string }>(unsupported))?.code).toBe('inbound_sources_unsupported')
    } finally {
      await deleteChannelIfExists(request, token, channelId)
      await deleteChannelIfExists(request, token, chatChannelId)
    }
  })

  test('applies the shared-channel access matrix to GET and PUT', async ({ request }) => {
    const stamp = Date.now()
    const password = `Secret-${stamp}-Aa1!`
    let adminToken: string | null = null
    let sharedChannelId: string | null = null
    let ownChannelId: string | null = null
    let delegatedRoleId: string | null = null
    let delegatedUserId: string | null = null
    let ownerOnlyRoleId: string | null = null
    let ownerOnlyUserId: string | null = null
    try {
      adminToken = await getAuthToken(request, 'admin')
      test.skip(!(await isChannelSeedingAvailable(request, adminToken)), 'OM_ENABLE_TEST_CHANNEL_SEEDING is not enabled.')
      const { tenantId, organizationId } = getTokenContext(adminToken)
      sharedChannelId = await seedSystemEmailChannel(request, adminToken)

      expect((await apiRequest(request, 'GET', sourcesPath(sharedChannelId), { token: adminToken })).status(), 'admin holds the elevated feature').toBe(200)
      const adminSave = await putSources(request, adminToken, sharedChannelId, ['Offers'])
      expect(adminSave.status()).toBe(200)

      const employeeToken = await getAuthToken(request, 'employee')
      expect((await apiRequest(request, 'GET', sourcesPath(sharedChannelId), { token: employeeToken })).status(), 'employee lacks the elevated feature').toBe(404)
      expect((await putSources(request, employeeToken, sharedChannelId, ['Invoices'])).status()).toBe(404)

      delegatedRoleId = await createRoleFixture(request, adminToken, { name: `qa-tc-035-delegated-${stamp}`, tenantId })
      await setRoleAclFeatures(request, adminToken, {
        roleId: delegatedRoleId,
        features: ['communication_channels.channel.inbound_sources.manage'],
        organizations: null,
      })
      const delegatedEmail = `qa-tc-035-delegated-${stamp}@example.com`
      delegatedUserId = await createUserFixture(request, adminToken, {
        email: delegatedEmail,
        password,
        organizationId,
        roles: [delegatedRoleId],
        name: 'QA TC-035 Delegated',
      })
      const delegatedToken = await getAuthToken(request, delegatedEmail, password)
      expect((await apiRequest(request, 'GET', sourcesPath(sharedChannelId), { token: delegatedToken })).status(), 'the elevated feature alone is enough for a shared channel').toBe(200)
      expect((await putSources(request, delegatedToken, sharedChannelId, ['Invoices'])).status()).toBe(200)
      expect((await readSources(request, adminToken, sharedChannelId)).inboundSources).toEqual(['Invoices'])

      ownChannelId = await seedConnectedChannel(request, adminToken, { displayName: `Matrix owner ${stamp}`, externalIdentifier: `matrix-${stamp}@example.com` })
      expect((await apiRequest(request, 'GET', sourcesPath(ownChannelId), { token: delegatedToken })).status(), 'the elevated feature grants nothing on a personal channel').toBe(404)

      ownerOnlyRoleId = await createRoleFixture(request, adminToken, { name: `qa-tc-035-owner-only-${stamp}`, tenantId })
      await setRoleAclFeatures(request, adminToken, {
        roleId: ownerOnlyRoleId,
        features: ['communication_channels.view', 'communication_channels.connect_user_channel'],
        organizations: null,
      })
      const ownerOnlyEmail = `qa-tc-035-owner-${stamp}@example.com`
      ownerOnlyUserId = await createUserFixture(request, adminToken, {
        email: ownerOnlyEmail,
        password,
        organizationId,
        roles: [ownerOnlyRoleId],
        name: 'QA TC-035 Owner only',
      })
      const ownerOnlyToken = await getAuthToken(request, ownerOnlyEmail, password)
      expect((await apiRequest(request, 'GET', sourcesPath(sharedChannelId), { token: ownerOnlyToken })).status(), 'connect_user_channel does not reach a shared channel').toBe(404)
      expect((await putSources(request, ownerOnlyToken, sharedChannelId, ['Offers'])).status()).toBe(404)
    } finally {
      if (adminToken && sharedChannelId) await putSources(request, adminToken, sharedChannelId, null).catch(() => undefined)
      await deleteChannelIfExists(request, adminToken, ownChannelId)
      await deleteUserIfExists(request, adminToken, delegatedUserId)
      await deleteUserIfExists(request, adminToken, ownerOnlyUserId)
      await deleteRoleIfExists(request, adminToken, delegatedRoleId)
      await deleteRoleIfExists(request, adminToken, ownerOnlyRoleId)
    }
  })

  test('masks channels of another organization and of another tenant on GET and PUT', async ({ request }) => {
    const stamp = Date.now()
    const password = `Secret-${stamp}-Aa1!`
    let superadminToken: string | null = null
    let adminToken: string | null = null
    let otherOrgId: string | null = null
    let otherOrgRoleId: string | null = null
    let otherOrgUserId: string | null = null
    let otherOrgToken: string | null = null
    let otherOrgPersonalId: string | null = null
    let otherOrgSharedId: string | null = null
    let otherTenantId: string | null = null
    let otherTenantOrgId: string | null = null
    let otherTenantRoleId: string | null = null
    let otherTenantUserId: string | null = null
    let otherTenantToken: string | null = null
    let otherTenantChannelId: string | null = null
    const channelFeatures = [
      'communication_channels.view',
      'communication_channels.connect_user_channel',
      'communication_channels.channel.inbound_sources.manage',
      'communication_channels.admin',
    ]
    try {
      adminToken = await getAuthToken(request, 'admin')
      test.skip(!(await isChannelSeedingAvailable(request, adminToken)), 'OM_ENABLE_TEST_CHANNEL_SEEDING is not enabled.')
      superadminToken = await getAuthToken(request, 'superadmin')
      const { tenantId } = getTokenContext(adminToken)

      otherOrgId = await createOrganizationFixture(request, superadminToken, { name: `QA TC-035 Org B ${stamp}`, tenantId })
      otherOrgRoleId = await createRoleFixture(request, superadminToken, { name: `qa-tc-035-org-b-${stamp}`, tenantId })
      await setRoleAclFeatures(request, superadminToken, { roleId: otherOrgRoleId, features: channelFeatures, organizations: [otherOrgId] })
      const otherOrgEmail = `qa-tc-035-org-b-${stamp}@example.com`
      otherOrgUserId = await createUserFixture(request, superadminToken, {
        email: otherOrgEmail, password, organizationId: otherOrgId, roles: [otherOrgRoleId], name: 'QA TC-035 Org B',
      })
      otherOrgToken = await getAuthToken(request, otherOrgEmail, password)
      otherOrgPersonalId = await seedConnectedChannel(request, otherOrgToken, { displayName: `Org B mailbox ${stamp}`, externalIdentifier: `org-b-${stamp}@example.com` })
      otherOrgSharedId = await seedSystemEmailChannel(request, otherOrgToken)
      expect((await readSources(request, otherOrgToken, otherOrgSharedId)).supported, 'the owner organization can read its shared channel').toBe(true)

      const tenantResponse = await apiRequest(request, 'POST', '/api/directory/tenants', { token: superadminToken, data: { name: `QA TC-035 Tenant B ${stamp}` } })
      expect(tenantResponse.status()).toBe(201)
      otherTenantId = expectId((await readJsonSafe<{ id?: string }>(tenantResponse))?.id, 'tenant id')
      otherTenantOrgId = await createOrganizationFixture(request, superadminToken, { name: `QA TC-035 Tenant B org ${stamp}`, tenantId: otherTenantId })
      otherTenantRoleId = await createRoleFixture(request, superadminToken, { name: `qa-tc-035-tenant-b-${stamp}`, tenantId: otherTenantId })
      await setRoleAclFeatures(request, superadminToken, { roleId: otherTenantRoleId, features: channelFeatures, organizations: [otherTenantOrgId] })
      const otherTenantEmail = `qa-tc-035-tenant-b-${stamp}@example.com`
      otherTenantUserId = await createUserFixture(request, superadminToken, {
        email: otherTenantEmail, password, organizationId: otherTenantOrgId, roles: [otherTenantRoleId], name: 'QA TC-035 Tenant B',
      })
      otherTenantToken = await getAuthToken(request, otherTenantEmail, password)
      otherTenantChannelId = await seedConnectedChannel(request, otherTenantToken, { displayName: `Tenant B mailbox ${stamp}`, externalIdentifier: `tenant-b-${stamp}@example.com` })

      for (const foreignId of [otherOrgPersonalId, otherOrgSharedId, otherTenantChannelId]) {
        expect((await apiRequest(request, 'GET', sourcesPath(foreignId), { token: adminToken })).status(), `GET ${foreignId} from organization A`).toBe(404)
        expect((await putSources(request, adminToken, foreignId, ['Offers'])).status(), `PUT ${foreignId} from organization A`).toBe(404)
      }
      expect((await readSources(request, otherOrgToken, otherOrgSharedId)).inboundSources, 'the foreign PUT changed nothing').toBeNull()
      expect((await readSources(request, otherTenantToken, otherTenantChannelId)).inboundSources).toBeNull()
    } finally {
      await deleteChannelIfExists(request, otherOrgToken, otherOrgPersonalId)
      await deleteChannelIfExists(request, otherTenantToken, otherTenantChannelId)
      if (otherOrgToken && otherOrgSharedId) {
        await apiRequest(request, 'DELETE', `/api/communication_channels/admin/channels/${encodeURIComponent(otherOrgSharedId)}`, { token: otherOrgToken }).catch(() => undefined)
      }
      await deleteUserIfExists(request, superadminToken, otherOrgUserId)
      await deleteUserIfExists(request, superadminToken, otherTenantUserId)
      await deleteRoleIfExists(request, superadminToken, otherOrgRoleId)
      await deleteRoleIfExists(request, superadminToken, otherTenantRoleId)
      await deleteOrganizationIfExists(request, superadminToken, otherOrgId)
      await deleteOrganizationIfExists(request, superadminToken, otherTenantOrgId)
      if (superadminToken && otherTenantId) await deleteGeneralEntityIfExists(request, superadminToken, '/api/directory/tenants', otherTenantId)
    }
  })

  test('lets the owner pick folders in the profile dialog', async ({ page, request }) => {
    const stamp = Date.now()
    let token: string | null = null
    let channelId: string | null = null
    const displayName = `Dialog mailbox ${stamp}`
    try {
      token = await getAuthToken(request, 'admin')
      test.skip(!(await isChannelSeedingAvailable(request, token)), 'OM_ENABLE_TEST_CHANNEL_SEEDING is not enabled.')
      channelId = await seedConnectedChannel(request, token, {
        displayName,
        externalIdentifier: `dialog-${stamp}@example.com`,
      })

      await login(page, 'admin')
      await page.goto('/backend/profile/communication-channels')
      const row = page.getByRole('row').filter({ hasText: displayName })
      await row.getByRole('button', { name: 'Open actions' }).click()
      await page.getByRole('menuitem', { name: 'Inbound folders' }).click()

      const dialog = page.getByRole('dialog', { name: 'Inbound folders' })
      await expect(dialog.getByLabel('INBOX')).toHaveAttribute('data-state', 'checked')
      await expect(dialog.getByText('Sent — Holds sent or discarded mail')).toBeVisible()
      await dialog.getByLabel('Offers').click()
      await dialog.getByLabel('INBOX').click()
      await dialog.getByRole('button', { name: 'Save' }).click()
      await expect(dialog).toBeHidden()

      await expect.poll(async () => (await readSources(request, token as string, channelId as string)).inboundSources).toEqual(['Offers'])

      await page.reload()
      await page.getByRole('row').filter({ hasText: displayName }).getByRole('button', { name: 'Open actions' }).click()
      await page.getByRole('menuitem', { name: 'Inbound folders' }).click()
      await expect(page.getByRole('dialog', { name: 'Inbound folders' }).getByLabel('Offers')).toHaveAttribute('data-state', 'checked')
    } finally {
      await deleteChannelIfExists(request, token, channelId)
    }
  })
})
