import { expect, test } from '@playwright/test'
import { apiRequest } from '@open-mercato/core/helpers/integration/api'
import { createNotificationFixture } from '@open-mercato/core/helpers/integration/notificationsFixtures'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'
import {
  configureTeams,
  createTeamsSandbox,
  enableTeamsForType,
  findFakeTeamsActivities,
  installBot,
  linkSandboxUser,
  notifySandboxUser,
  readDelivery,
  readMe,
  waitForDeliveryStatus,
} from './fixtures'
import { FAKE_SERVICE_URL, installActivity, makeTeamsChat, postBotActivity, signFakeBotToken } from './helpers/teamsJwt'

test.describe('TC-CHANNEL-TEAMS-009: disabled integration and internal types', () => {
  test('a disabled integration turns off the bot, linking, the test message and delivery', async ({ request }) => {
    test.setTimeout(240_000)
    const sandbox = await createTeamsSandbox(request, 'TC-TEAMS-009a')
    try {
      await configureTeams(request, sandbox)
      const chat = await linkSandboxUser(request, sandbox)
      await enableTeamsForType(request, sandbox)
      const { linkToken } = await installBot(request, sandbox)

      const disabled = await apiRequest(request, 'PUT', '/api/integrations/channel_teams/state', {
        token: sandbox.token,
        data: { isEnabled: false },
      })
      expect(disabled.status(), 'disabling the Teams integration').toBe(200)

      const fresh = makeTeamsChat()
      const jwt = await signFakeBotToken({ appId: sandbox.appId, serviceUrl: FAKE_SERVICE_URL })
      const install = installActivity(fresh, sandbox.entraTenantId, sandbox.appId)
      expect((await postBotActivity(request, sandbox.botPath, install, `Bearer ${jwt}`)).status()).toBe(401)
      expect(findFakeTeamsActivities(fresh.conversationId)).toHaveLength(0)

      const confirm = await apiRequest(request, 'POST', '/api/channel_teams/link/confirm', {
        token: sandbox.token,
        data: { token: linkToken },
      })
      expect(confirm.status()).toBe(409)
      expect(await confirm.json()).toMatchObject({ code: 'integration_disabled' })

      expect(await readMe(request, sandbox.token)).toMatchObject({ configured: true, enabled: false, status: 'active' })
      const testMessage = await apiRequest(request, 'POST', '/api/channel_teams/me/test', { token: sandbox.token })
      expect(testMessage.status()).toBe(409)
      expect(await testMessage.json()).toMatchObject({ code: 'integration_disabled' })

      const setup = await apiRequest(request, 'GET', '/api/channel_teams/setup', { token: sandbox.token })
      expect(await setup.json()).toMatchObject({ configured: true, enabled: false })

      const whileDisabled = await notifySandboxUser(request, sandbox, 'TC-TEAMS-009 while disabled')
      await drainIntegrationQueue('teams-deliveries')
      expect(await readDelivery(sandbox.tenantId, whileDisabled)).toBeNull()
      expect(JSON.stringify(findFakeTeamsActivities(chat.conversationId))).not.toContain('TC-TEAMS-009 while disabled')
    } finally {
      await sandbox.dispose()
    }
  })

  test('the hidden admin custom-message type never reaches Teams without an explicit override', async ({ request }) => {
    test.setTimeout(240_000)
    const sandbox = await createTeamsSandbox(request, 'TC-TEAMS-009b')
    try {
      await configureTeams(request, sandbox)
      const chat = await linkSandboxUser(request, sandbox)
      await enableTeamsForType(request, sandbox)

      const custom = await createNotificationFixture(request, sandbox.token, {
        recipientUserId: sandbox.userId,
        type: 'admin.custom_message',
        title: 'TC-TEAMS-009 custom message',
        body: 'TC-TEAMS-009 custom message body',
      })
      const sentinel = await notifySandboxUser(request, sandbox, 'TC-TEAMS-009 sentinel')
      await waitForDeliveryStatus(sandbox.tenantId, sentinel, 'sent')

      expect(await readDelivery(sandbox.tenantId, custom)).toBeNull()
      expect(JSON.stringify(findFakeTeamsActivities(chat.conversationId))).not.toContain('TC-TEAMS-009 custom message')
    } finally {
      await sandbox.dispose()
    }
  })
})
