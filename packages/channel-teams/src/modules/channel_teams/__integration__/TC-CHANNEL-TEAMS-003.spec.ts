import { expect, test } from '@playwright/test'
import { apiRequest } from '@open-mercato/core/helpers/integration/api'
import {
  configureTeams,
  createTeamsSandbox,
  installBot,
  readMe,
  type TeamsSandbox,
} from './fixtures'

test.describe('TC-CHANNEL-TEAMS-003: account linking', () => {

  test('preview, tenant isolation, confirm and single use', async ({ request }) => {
    test.setTimeout(180_000)
    let sandbox: TeamsSandbox | null = null
    let foreign: TeamsSandbox | null = null
    try {
      sandbox = await createTeamsSandbox(request, 'TC-TEAMS-003')
      foreign = await createTeamsSandbox(request, 'TC-TEAMS-003-foreign')
      await configureTeams(request, sandbox)
      const { chat, linkToken } = await installBot(request, sandbox)
      const previewPath = `/api/channel_teams/link?token=${linkToken}`
      const confirm = (token: string) =>
        apiRequest(request, 'POST', '/api/channel_teams/link/confirm', { token, data: { token: linkToken } })

      expect((await apiRequest(request, 'GET', previewPath, { token: foreign.token })).status()).toBe(404)
      expect((await confirm(foreign.token)).status()).toBe(404)

      const preview = await apiRequest(request, 'GET', previewPath, { token: sandbox.token })
      expect(preview.status()).toBe(200)
      expect(await preview.json()).toMatchObject({ displayName: chat.userName })

      expect((await confirm(sandbox.token)).status()).toBe(200)
      expect((await confirm(sandbox.token)).status(), 'the token is single use').toBe(404)
      expect(await readMe(request, sandbox.token)).toMatchObject({
        configured: true,
        enabled: true,
        status: 'active',
        displayName: chat.userName,
      })
      expect(await readMe(request, foreign.token)).toMatchObject({ status: 'none' })
    } finally {
      await foreign?.dispose()
      await sandbox?.dispose()
    }
  })
})
