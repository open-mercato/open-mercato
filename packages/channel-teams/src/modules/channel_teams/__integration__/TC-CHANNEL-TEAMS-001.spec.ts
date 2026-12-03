import { expect, test } from '@playwright/test'
import JSZip from 'jszip'
import { apiRequest } from '@open-mercato/core/helpers/integration/api'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { configureTeams, createTeamsSandbox } from './fixtures'

test.describe('TC-CHANNEL-TEAMS-001: setup, app package and channel catalogue', () => {
  test('admin gets the endpoint and a manifest zip; a connect-only user gets 403', async ({ request }) => {
    test.setTimeout(120_000)
    const sandbox = await createTeamsSandbox(request, 'TC-TEAMS-001')
    try {
      const unconfigured = await apiRequest(request, 'GET', '/api/channel_teams/app-package', { token: sandbox.token })
      expect(unconfigured.status()).toBe(409)

      await configureTeams(request, sandbox)

      const setup = await apiRequest(request, 'GET', '/api/channel_teams/setup', { token: sandbox.token })
      expect(setup.status()).toBe(200)
      const setupText = await setup.text()
      expect(setupText).not.toContain('qa-teams-client-secret')
      expect(JSON.parse(setupText)).toMatchObject({
        configured: true,
        enabled: true,
        messagingEndpoint: `https://om.example.test${sandbox.botPath}`,
        links: { active: 0, pending: 0, blocked: 0 },
      })

      const packageResponse = await apiRequest(request, 'GET', '/api/channel_teams/app-package', { token: sandbox.token })
      expect(packageResponse.status()).toBe(200)
      expect(packageResponse.headers()['content-type']).toContain('application/zip')
      const zip = await JSZip.loadAsync(await packageResponse.body())
      expect(Object.keys(zip.files).sort()).toEqual(['color.png', 'manifest.json', 'outline.png'])
      const manifest = JSON.parse(await zip.file('manifest.json')!.async('string')) as { bots: Array<{ botId: string }> }
      expect(manifest.bots[0]?.botId).toBe(sandbox.appId)

      const memberToken = await sandbox.createMemberToken()
      for (const path of ['/api/channel_teams/setup', '/api/channel_teams/app-package']) {
        const denied = await apiRequest(request, 'GET', path, { token: memberToken })
        expect(denied.status(), `${path} requires channel_teams.configure`).toBe(403)
      }

      const channels = await apiRequest(request, 'GET', '/api/notifications/channels', { token: sandbox.token })
      expect(channels.status()).toBe(200)
      const items = (await readJsonSafe<{ items: Array<{ id: string }> }>(channels))?.items ?? []
      expect(items.map((item) => item.id)).toContain('teams')
    } finally {
      await sandbox.dispose()
    }
  })
})
