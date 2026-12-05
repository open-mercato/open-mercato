import { expect, test } from '@playwright/test'
import { apiRequest } from '@open-mercato/core/helpers/integration/api'
import {
  configureTeams,
  createTeamsSandbox,
  findFakeTeamsActivities,
  linkSandboxUser,
  readMe,
  LOCK_HEADER,
} from './fixtures'

test.describe('TC-CHANNEL-TEAMS-007: test message and disconnect', () => {

  test('sends a test card; a stale disconnect is 409 and a fresh one succeeds', async ({ request }) => {
    test.setTimeout(120_000)
    const sandbox = await createTeamsSandbox(request, 'TC-TEAMS-007')
    try {
      await configureTeams(request, sandbox)
      const chat = await linkSandboxUser(request, sandbox)
      const before = findFakeTeamsActivities(chat.conversationId).length
      const sent = await apiRequest(request, 'POST', '/api/channel_teams/me/test', { token: sandbox.token })
      expect(sent.status()).toBe(200)
      expect(findFakeTeamsActivities(chat.conversationId)).toHaveLength(before + 1)

      const me = await readMe(request, sandbox.token)
      const disconnect = (updatedAt: string) =>
        apiRequest(request, 'DELETE', '/api/channel_teams/me', { token: sandbox.token, headers: { [LOCK_HEADER]: updatedAt } })
      const stale = await disconnect(new Date(Date.parse(me.updatedAt as string) - 60_000).toISOString())
      expect(stale.status()).toBe(409)
      expect(await readMe(request, sandbox.token)).toMatchObject({ status: 'active' })

      expect((await disconnect(me.updatedAt as string)).status()).toBe(200)
      expect(await readMe(request, sandbox.token)).toMatchObject({ status: 'none' })
    } finally {
      await sandbox.dispose()
    }
  })
})
