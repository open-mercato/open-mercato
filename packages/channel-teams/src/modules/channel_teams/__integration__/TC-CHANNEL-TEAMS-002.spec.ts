import { expect, test } from '@playwright/test'
import { apiRequest } from '@open-mercato/core/helpers/integration/api'
import {
  configureTeams,
  createTeamsSandbox,
  findFakeTeamsActivities,
  installBot,
} from './fixtures'
import { FAKE_SERVICE_URL, installActivity, makeTeamsChat, postBotActivity, signFakeBotToken } from './helpers/teamsJwt'

test.describe('TC-CHANNEL-TEAMS-002: bot endpoint authentication', () => {
  test('rejects missing and malformed tokens with 401 and oversize bodies with 413', async ({ request }) => {
    test.setTimeout(120_000)
    const sandbox = await createTeamsSandbox(request, 'TC-TEAMS-002a')
    try {
      await configureTeams(request, sandbox)
      const activity = installActivity(makeTeamsChat(), sandbox.entraTenantId, sandbox.appId)
      for (const authorization of [null, 'Bearer not-a-jwt', 'Basic dXNlcjpwYXNz']) {
        const response = await postBotActivity(request, sandbox.botPath, activity, authorization)
        expect(response.status(), `authorization ${authorization}`).toBe(401)
      }
      const oversize = await postBotActivity(request, sandbox.botPath, { ...activity, padding: 'x'.repeat(300 * 1024) }, null)
      expect(oversize.status()).toBe(413)
    } finally {
      await sandbox.dispose()
    }
  })

  test('rejects foreign audience, tenant and serviceUrl; a valid install sends a connect card', async ({ request }) => {
    test.setTimeout(120_000)
    const sandbox = await createTeamsSandbox(request, 'TC-TEAMS-002b')
    try {
      await configureTeams(request, sandbox)
      const chat = makeTeamsChat()
      const activity = installActivity(chat, sandbox.entraTenantId, sandbox.appId)
      const valid = `Bearer ${await signFakeBotToken({ appId: sandbox.appId, serviceUrl: FAKE_SERVICE_URL })}`

      const foreignAudience = await signFakeBotToken({ appId: makeTeamsChat().aadObjectId, serviceUrl: FAKE_SERVICE_URL })
      expect((await postBotActivity(request, sandbox.botPath, activity, `Bearer ${foreignAudience}`)).status()).toBe(401)

      const foreignTenant = installActivity(chat, makeTeamsChat().aadObjectId, sandbox.appId)
      expect((await postBotActivity(request, sandbox.botPath, foreignTenant, valid)).status()).toBe(401)

      const evilUrl = 'https://evil.example/'
      const evilToken = await signFakeBotToken({ appId: sandbox.appId, serviceUrl: evilUrl })
      const evil = await postBotActivity(request, sandbox.botPath, { ...activity, serviceUrl: evilUrl }, `Bearer ${evilToken}`)
      expect(evil.status()).toBe(400)
      expect(findFakeTeamsActivities(chat.conversationId)).toHaveLength(0)

      await installBot(request, sandbox, chat)
      expect(findFakeTeamsActivities(chat.conversationId)).toHaveLength(1)
      const setup = await apiRequest(request, 'GET', '/api/channel_teams/setup', { token: sandbox.token })
      expect(await setup.json()).toMatchObject({ links: { active: 0, pending: 1, blocked: 0 } })
    } finally {
      await sandbox.dispose()
    }
  })
})
