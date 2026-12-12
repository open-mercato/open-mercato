import { expect, test } from '@playwright/test'
import {
  configureTeams,
  createTeamsSandbox,
  enableTeamsForType,
  findFakeTeamsActivities,
  forgetFakeActivities,
  linkSandboxUser,
  notifySandboxUser,
  readMe,
  waitForDeliveryStatus,
} from './fixtures'
import { makeTeamsChat } from './helpers/teamsJwt'

test.describe('TC-CHANNEL-TEAMS-006: blocked and throttled sends', () => {

  test('403 MessageWritesBlocked fails the delivery and marks the link blocked', async ({ request }) => {
    test.setTimeout(180_000)
    const sandbox = await createTeamsSandbox(request, 'TC-TEAMS-006a')
    try {
      await configureTeams(request, sandbox)
      await linkSandboxUser(request, sandbox, makeTeamsChat('fake-blocked'))
      await enableTeamsForType(request, sandbox)
      const notificationId = await notifySandboxUser(request, sandbox, 'TC-TEAMS-006 blocked')
      const row = await waitForDeliveryStatus(sandbox.tenantId, notificationId, 'failed')
      expect(row.last_error).toContain('MessageWritesBlocked')
      expect(await readMe(request, sandbox.token)).toMatchObject({ status: 'blocked' })
    } finally {
      await sandbox.dispose()
    }
  })

  test('429 then 200 ends sent after two attempts', async ({ request }) => {
    test.setTimeout(180_000)
    const sandbox = await createTeamsSandbox(request, 'TC-TEAMS-006b')
    try {
      await configureTeams(request, sandbox)
      const chat = await linkSandboxUser(request, sandbox, makeTeamsChat('fake-throttle-once'))
      forgetFakeActivities(chat.conversationId)
      await enableTeamsForType(request, sandbox)
      const notificationId = await notifySandboxUser(request, sandbox, 'TC-TEAMS-006 throttled')
      const row = await waitForDeliveryStatus(sandbox.tenantId, notificationId, 'sent')
      expect(row.attempts).toBe(2)
      expect(findFakeTeamsActivities(chat.conversationId).map((entry) => entry.status)).toEqual([429, 200])
    } finally {
      await sandbox.dispose()
    }
  })
})
