import { randomUUID } from 'node:crypto'
import path from 'node:path'
import fs from 'node:fs'
import { expect, type APIRequestContext, type Page } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { resolveAppRoot } from '@open-mercato/core/helpers/integration/appRoot'
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import {
  deleteGeneralEntityIfExists,
  expectId,
  getTokenScope,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures'
import { createNotificationFixture } from '@open-mercato/core/helpers/integration/notificationsFixtures'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'
import { findFakeTeamsActivities, readFakeTeamsLog, resolveFakeTeamsLogPath } from '../lib/fake-connector'
import {
  ensureHarnessKey,
  FAKE_SERVICE_URL,
  installActivity,
  makeTeamsChat,
  postBotActivity,
  signFakeBotToken,
  type TeamsChat,
} from './helpers/teamsJwt'

// The Playwright process runs from the repo root; the app, workers and spec must share one queue dir.
if (!process.env.QUEUE_BASE_DIR?.trim()) {
  process.env.QUEUE_BASE_DIR = path.resolve(resolveAppRoot(), '.mercato/queue')
}

export { findFakeTeamsActivities }

/** Ships as in_app + email only, so `teams` stays off until the tenant admin enables it. */
export const NOTIFICATION_TYPE = 'business_rules.rule.execution_failed'
const TEAMS_TYPE_CHANNEL_PATH = `/api/notifications/types/${NOTIFICATION_TYPE}/channels/teams`
export const LOCK_HEADER = 'x-om-ext-optimistic-lock-expected-updated-at'

const PASSWORD = 'Tc-Teams-Fixture-1!'
/** Rows with no delete API; only ever removed for the sandbox's own tenant. */
const TENANT_TABLES = [
  'channel_teams_notification_deliveries',
  'channel_teams_user_links',
  'notifications',
  'notification_preferences',
  'notification_type_overrides',
  'integration_credentials',
  'integration_states',
]
const ADMIN_FEATURES = [
  'channel_teams.view',
  'channel_teams.configure',
  'channel_teams.connect',
  'integrations.view',
  'integrations.manage',
  'integrations.credentials.manage',
  'notifications.view',
  'notifications.create',
  'notifications.manage',
  'notifications.manage_preferences',
  'communication_channels.view',
  'communication_channels.connect_user_channel',
]

export type TeamsMe = {
  configured: boolean
  enabled: boolean
  status: 'none' | 'pending' | 'active' | 'blocked' | 'uninstalled'
  linkId: string | null
  displayName: string | null
  updatedAt: string | null
}

export type TeamsDeliveryRow = { status: string; attempts: number; sent_at: string | null; last_error: string | null }

export type TeamsSandbox = {
  tenantId: string
  organizationId: string
  userId: string
  email: string
  token: string
  appId: string
  entraTenantId: string
  botPath: string
  /** A user of the same sandbox who only holds `channel_teams.connect`. */
  createMemberToken: () => Promise<string>
  dispose: () => Promise<void>
}

/** A throwaway tenant, so credentials, type eligibility, preferences and links never touch the shared one. */
export async function createTeamsSandbox(request: APIRequestContext, label: string): Promise<TeamsSandbox> {
  await ensureHarnessKey()
  const superToken = await getAuthToken(request, 'superadmin')
  const stamp = `${Date.now()}-${randomUUID().slice(0, 8)}`
  let tenantId: string | null = null
  let organizationId: string | null = null
  const roleIds: string[] = []
  const userIds: string[] = []

  const dispose = async () => {
    if (tenantId) {
      await withClient(async (client) => {
        for (const table of TENANT_TABLES) await client.query(`delete from ${table} where tenant_id = $1`, [tenantId])
      })
    }
    for (const userId of userIds) await deleteUserIfExists(request, superToken, userId)
    for (const roleId of roleIds) await deleteRoleIfExists(request, superToken, roleId)
    await deleteOrganizationIfExists(request, superToken, organizationId)
    await deleteGeneralEntityIfExists(request, superToken, '/api/directory/tenants', tenantId)
  }

  try {
    const tenantResponse = await apiRequest(request, 'POST', '/api/directory/tenants', {
      token: superToken,
      data: { name: `${label} ${stamp}` },
    })
    expect(tenantResponse.status()).toBe(201)
    const ownTenantId = expectId((await readJsonSafe<{ id?: string }>(tenantResponse))?.id, 'Tenant creation returns an id')
    tenantId = ownTenantId
    const ownOrganizationId = await createOrganizationFixture(request, superToken, {
      name: `${label} ${stamp}`,
      tenantId: ownTenantId,
    })
    organizationId = ownOrganizationId

    const createUser = async (kind: string, features: string[]) => {
      const roleId = await createRoleFixture(request, superToken, { name: `${label} ${kind} ${stamp}`, tenantId: ownTenantId })
      roleIds.push(roleId)
      await setRoleAclFeatures(request, superToken, { roleId, features, organizations: [ownOrganizationId] })
      const email = `qa-${label}-${kind}-${stamp}@test.invalid`.toLowerCase()
      const userId = await createUserFixture(request, superToken, {
        email,
        password: PASSWORD,
        organizationId: ownOrganizationId,
        roles: [roleId],
      })
      userIds.push(userId)
      return { email, userId, token: await getAuthToken(request, email, PASSWORD) }
    }

    const admin = await createUser('admin', ADMIN_FEATURES)
    expect(getTokenScope(admin.token).tenantId).toBe(ownTenantId)
    const appId = randomUUID()

    return {
      tenantId: ownTenantId,
      organizationId: ownOrganizationId,
      userId: admin.userId,
      email: admin.email,
      token: admin.token,
      appId,
      entraTenantId: randomUUID(),
      botPath: `/api/channel_teams/bot/${ownTenantId}/${ownOrganizationId}`,
      createMemberToken: async () => (await createUser('member', ['channel_teams.connect'])).token,
      dispose,
    }
  } catch (error) {
    await dispose()
    throw error
  }
}

export async function configureTeams(request: APIRequestContext, sandbox: TeamsSandbox): Promise<void> {
  const saved = await apiRequest(request, 'PUT', '/api/integrations/channel_teams/credentials', {
    token: sandbox.token,
    data: {
      credentials: {
        appId: sandbox.appId,
        clientSecret: 'qa-teams-client-secret',
        entraTenantId: sandbox.entraTenantId,
        publicBaseUrl: 'https://om.example.test',
      },
    },
  })
  expect(saved.status(), 'saving Teams credentials').toBe(200)
  const enabled = await apiRequest(request, 'PUT', '/api/integrations/channel_teams/state', {
    token: sandbox.token,
    data: { isEnabled: true },
  })
  expect(enabled.status(), 'enabling the Teams integration').toBe(200)
}

/** Posts a fake-signed install and returns the one-time token from the connect card the bot sent. */
export async function installBot(
  request: APIRequestContext,
  sandbox: TeamsSandbox,
  chat: TeamsChat = makeTeamsChat(),
): Promise<{ chat: TeamsChat; linkToken: string }> {
  const jwt = await signFakeBotToken({ appId: sandbox.appId, serviceUrl: FAKE_SERVICE_URL })
  const response = await postBotActivity(
    request,
    sandbox.botPath,
    installActivity(chat, sandbox.entraTenantId, sandbox.appId),
    `Bearer ${jwt}`,
  )
  expect(response.status(), 'fake-signed install is accepted').toBe(200)
  const card = JSON.stringify(findFakeTeamsActivities(chat.conversationId).at(-1)?.activity ?? {})
  const linkToken = /\/backend\/channel_teams\/connect\?token=([A-Za-z0-9_-]{43})/.exec(card)?.[1]
  expect(linkToken, 'the connect card carries a one-time token').toBeTruthy()
  return { chat, linkToken: linkToken as string }
}

export async function linkSandboxUser(
  request: APIRequestContext,
  sandbox: TeamsSandbox,
  requestedChat: TeamsChat = makeTeamsChat(),
): Promise<TeamsChat> {
  const { chat, linkToken } = await installBot(request, sandbox, requestedChat)
  const confirmed = await apiRequest(request, 'POST', '/api/channel_teams/link/confirm', {
    token: sandbox.token,
    data: { token: linkToken },
  })
  expect(confirmed.status(), 'confirming the link').toBe(200)
  return chat
}

export async function readMe(request: APIRequestContext, token: string): Promise<TeamsMe> {
  const response = await apiRequest(request, 'GET', '/api/channel_teams/me', { token })
  expect(response.status()).toBe(200)
  return (await readJsonSafe<TeamsMe>(response)) as TeamsMe
}

export async function enableTeamsForType(request: APIRequestContext, sandbox: TeamsSandbox): Promise<void> {
  const response = await apiRequest(request, 'PUT', TEAMS_TYPE_CHANNEL_PATH, { token: sandbox.token })
  expect(response.status(), 'admin enables teams for the type').toBe(200)
}

export async function notifySandboxUser(request: APIRequestContext, sandbox: TeamsSandbox, title: string): Promise<string> {
  const id = await createNotificationFixture(request, sandbox.token, {
    recipientUserId: sandbox.userId,
    type: NOTIFICATION_TYPE,
    title,
    body: `${title} body`,
  })
  await drainIntegrationQueue('events')
  return id
}

export async function readDelivery(tenantId: string, notificationId: string): Promise<TeamsDeliveryRow | null> {
  return withClient(async (client) => {
    const result = await client.query<TeamsDeliveryRow>(
      `select status, attempts, sent_at, last_error from channel_teams_notification_deliveries
        where tenant_id = $1 and notification_id = $2`,
      [tenantId, notificationId],
    )
    return result.rows[0] ?? null
  })
}

export async function waitForDeliveryStatus(
  tenantId: string,
  notificationId: string,
  status: string,
): Promise<TeamsDeliveryRow> {
  await expect
    .poll(
      async () => {
        await drainIntegrationQueue('teams-deliveries')
        return (await readDelivery(tenantId, notificationId))?.status ?? null
      },
      { timeout: 90_000, intervals: [1_000] },
    )
    .toBe(status)
  return (await readDelivery(tenantId, notificationId)) as TeamsDeliveryRow
}

/** Drops one chat's sink entries, so the `fake-throttle-once` 429 is not already spent on the connect cards. */
export function forgetFakeActivities(conversationId: string): void {
  const kept = readFakeTeamsLog().filter((entry) => entry.conversationId !== conversationId)
  fs.writeFileSync(resolveFakeTeamsLogPath(), kept.map((entry) => `${JSON.stringify(entry)}\n`).join(''), 'utf8')
}

export async function loginSandboxUser(page: Page, sandbox: TeamsSandbox): Promise<void> {
  await page.context().clearCookies()
  const response = await page.request.post('/api/auth/login', { form: { email: sandbox.email, password: PASSWORD } })
  expect(response.ok(), 'UI login of the sandbox user').toBeTruthy()
  const baseUrl = process.env.BASE_URL || 'http://localhost:3000'
  await page.context().addCookies(
    Object.entries({
      om_selected_tenant: sandbox.tenantId,
      om_selected_org: sandbox.organizationId,
      locale: 'en',
      om_demo_notice_ack: 'ack',
      om_cookie_notice_ack: 'ack',
      om_feedback_suppress: '1',
    }).map(([name, value]) => ({ name, value, url: baseUrl })),
  )
}
