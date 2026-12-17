import { expect, test } from '@playwright/test'
import { apiRequest } from '@open-mercato/core/helpers/integration/api'
import {
  configureTeams,
  createTeamsSandbox,
  enableTeamsForType,
  findFakeTeamsActivities,
  linkSandboxUser,
  notifySandboxUser,
  readDelivery,
  waitForDeliveryStatus,
  NOTIFICATION_TYPE,
} from './fixtures'

test.describe('TC-CHANNEL-TEAMS-004/005: notification delivery and eligibility', () => {

  test('delivers only once the admin enables teams for the type and the user has not opted out', async ({ request }) => {
    test.setTimeout(240_000)
    const sandbox = await createTeamsSandbox(request, 'TC-TEAMS-004')
    try {
      await configureTeams(request, sandbox)
      const chat = await linkSandboxUser(request, sandbox)
      const setPreference = async (enabled: boolean) => {
        const response = await apiRequest(request, 'PUT', '/api/notifications/preferences', {
          token: sandbox.token,
          data: { preferences: [{ notificationTypeId: NOTIFICATION_TYPE, channel: 'teams', enabled }] },
        })
        expect(response.status()).toBe(200)
      }

      const notEligible = await notifySandboxUser(request, sandbox, 'TC-TEAMS-005 not eligible')

      await enableTeamsForType(request, sandbox)
      const delivered = await notifySandboxUser(request, sandbox, 'TC-TEAMS-004 delivered')
      const row = await waitForDeliveryStatus(sandbox.tenantId, delivered, 'sent')
      expect(row.attempts).toBe(1)
      expect(row.sent_at).toBeTruthy()
      const card = JSON.stringify(findFakeTeamsActivities(chat.conversationId).at(-1)?.activity)
      expect(card).toContain('application/vnd.microsoft.card.adaptive')
      expect(card).toContain('TC-TEAMS-004 delivered')

      await setPreference(false)
      const optedOut = await notifySandboxUser(request, sandbox, 'TC-TEAMS-004 opted out')
      await setPreference(true)
      const sentinel = await notifySandboxUser(request, sandbox, 'TC-TEAMS-004 sentinel')
      await waitForDeliveryStatus(sandbox.tenantId, sentinel, 'sent')

      expect(await readDelivery(sandbox.tenantId, notEligible)).toBeNull()
      expect(await readDelivery(sandbox.tenantId, optedOut)).toBeNull()
      const sink = JSON.stringify(findFakeTeamsActivities(chat.conversationId))
      expect(sink).not.toContain('TC-TEAMS-005 not eligible')
      expect(sink).not.toContain('TC-TEAMS-004 opted out')
    } finally {
      await sandbox.dispose()
    }
  })
})
