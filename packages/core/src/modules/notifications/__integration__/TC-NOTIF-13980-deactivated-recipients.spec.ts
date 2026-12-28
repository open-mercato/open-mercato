import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenScope } from '@open-mercato/core/helpers/integration/generalFixtures'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'
import { parseBooleanToken } from '@open-mercato/shared/lib/boolean'
import {
  clearCapturedSystemEmails,
  isChannelSeedingAvailable,
  listCapturedSystemEmails,
  seedSystemEmailChannel,
  waitForCapturedSystemEmail,
} from '@open-mercato/core/helpers/integration/communicationChannelsFixtures'

export const integrationMeta = { dependsOnModules: ['auth', 'notifications'] }

/**
 * TC-NOTIF-13980: deactivated staff accounts (the "Active" switch, `isConfirmed = false`) must not
 * receive notifications — no in-app row, e-mail, or push — while active and deleted-user controls
 * keep their behaviour.
 */

async function persistedRecipients(tenantId: string, type: string): Promise<string[]> {
  return withClient(async (client) => {
    const result = await client.query<{ recipient_user_id: string }>(
      'select recipient_user_id from notifications where tenant_id = $1 and type = $2 order by recipient_user_id',
      [tenantId, type],
    )
    return result.rows.map((row) => row.recipient_user_id)
  })
}

async function deleteNotificationsByType(tenantId: string, types: string[]): Promise<void> {
  if (types.length === 0) return
  await withClient(async (client) => {
    await client.query('delete from notifications where tenant_id = $1 and type = any($2::text[])', [tenantId, types])
  })
}

async function deactivateUser(request: APIRequestContext, token: string, userId: string): Promise<void> {
  const response = await apiRequest(request, 'PUT', '/api/auth/users', {
    token,
    data: { id: userId, isConfirmed: false },
  })
  expect(response.status(), 'PUT /api/auth/users (deactivate) should succeed').toBe(200)
}

test.describe('TC-NOTIF-13980: deactivated users receive no notifications', () => {
  test('role, batch and direct notifications skip deactivated and deleted users', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const scope = getTokenScope(token)
    const stamp = randomUUID()
    const typePrefix = `qa.notifications.13980.${stamp.slice(0, 8)}`
    const types = [`${typePrefix}.role`, `${typePrefix}.batch`, `${typePrefix}.single`]
    let roleId: string | null = null
    let activeUserId: string | null = null
    let inactiveUserId: string | null = null
    let deletedUserId: string | null = null

    try {
      roleId = await createRoleFixture(request, token, { name: `notif-13980-${stamp}` })
      const roleAclResponse = await apiRequest(request, 'PUT', '/api/auth/roles/acl', {
        token,
        data: {
          roleId,
          organizations: [scope.organizationId],
          features: [],
        },
      })
      expect(roleAclResponse.ok(), 'PUT /api/auth/roles/acl should succeed').toBeTruthy()
      const createMember = (label: string) => createUserFixture(request, token, {
        email: `notif-13980-${label}-${stamp}@example.test`,
        password: `Notif-13980-${randomUUID()}!`,
        organizationId: scope.organizationId,
        roles: [roleId!],
      })
      activeUserId = await createMember('active')
      inactiveUserId = await createMember('inactive')
      deletedUserId = await createMember('deleted')

      await deactivateUser(request, token, inactiveUserId)
      await deleteUserIfExists(request, token, deletedUserId)

      const roleResponse = await apiRequest(request, 'POST', '/api/notifications/role', {
        token,
        data: { type: types[0], title: 'Role fan-out', roleId },
      })
      expect(roleResponse.ok(), 'POST /api/notifications/role should succeed').toBeTruthy()
      expect(await persistedRecipients(scope.tenantId, types[0])).toEqual([activeUserId])

      const batchResponse = await apiRequest(request, 'POST', '/api/notifications/batch', {
        token,
        data: { type: types[1], title: 'Batch', recipientUserIds: [activeUserId, inactiveUserId] },
      })
      expect(batchResponse.ok(), 'batch with a deactivated member must still notify the active one').toBeTruthy()
      expect(await persistedRecipients(scope.tenantId, types[1])).toEqual([activeUserId])

      for (const recipientUserId of [inactiveUserId, deletedUserId]) {
        const response = await apiRequest(request, 'POST', '/api/notifications', {
          token,
          data: { type: types[2], title: 'Direct', recipientUserId },
        })
        expect(response.status(), 'direct notification to an inactive/deleted user must be rejected').toBe(404)
      }
      expect(await persistedRecipients(scope.tenantId, types[2])).toEqual([])

      const controlResponse = await apiRequest(request, 'POST', '/api/notifications', {
        token,
        data: { type: types[2], title: 'Direct', recipientUserId: activeUserId },
      })
      expect(controlResponse.status(), 'direct notification to an active user must succeed').toBe(201)
      expect(await persistedRecipients(scope.tenantId, types[2])).toEqual([activeUserId])
    } finally {
      await deleteNotificationsByType(scope.tenantId, types)
      await deleteUserIfExists(request, token, activeUserId)
      await deleteUserIfExists(request, token, inactiveUserId)
      await deleteUserIfExists(request, token, deletedUserId)
      await deleteRoleIfExists(request, token, roleId)
    }
  })

  test('a notification queued before deactivation is not e-mailed', async ({ request }) => {
    test.slow()
    // Deactivating between create and delivery is only deterministic when this spec drains the
    // events queue itself; managed workers (the ephemeral default) may deliver before the PUT lands.
    test.skip(
      parseBooleanToken(process.env.AUTO_SPAWN_WORKERS ?? 'true') !== false,
      'Requires AUTO_SPAWN_WORKERS=false so the spec controls when the events queue is drained.',
    )
    const token = await getAuthToken(request, 'admin')
    const scope = getTokenScope(token)
    const seedingAvailable = await isChannelSeedingAvailable(request, token)
    test.skip(!seedingAvailable, 'OM_ENABLE_TEST_CHANNEL_SEEDING is not enabled.')

    await seedSystemEmailChannel(request, token)
    await clearCapturedSystemEmails(request, token)

    const stamp = randomUUID()
    const type = `qa.notifications.13980.email.${stamp.slice(0, 8)}`
    const activeEmail = `notif-13980-mail-active-${stamp}@example.test`
    const inactiveEmail = `notif-13980-mail-inactive-${stamp}@example.test`
    const activeTitle = `QA 13980 active ${stamp}`
    const inactiveTitle = `QA 13980 inactive ${stamp}`
    let activeUserId: string | null = null
    let inactiveUserId: string | null = null

    try {
      const createUser = (email: string) => createUserFixture(request, token, {
        email,
        password: `Notif-13980-${randomUUID()}!`,
        organizationId: scope.organizationId,
        roles: [],
      })
      activeUserId = await createUser(activeEmail)
      inactiveUserId = await createUser(inactiveEmail)

      for (const [recipientUserId, title] of [[activeUserId, activeTitle], [inactiveUserId, inactiveTitle]] as const) {
        const response = await apiRequest(request, 'POST', '/api/notifications', {
          token,
          data: { type, title, body: 'Deactivation delivery check', recipientUserId },
        })
        expect(response.status(), 'POST /api/notifications should create the notification').toBe(201)
      }

      await deactivateUser(request, token, inactiveUserId)
      await drainIntegrationQueue('events')

      await waitForCapturedSystemEmail(
        request,
        token,
        (email) => email.metadata?.to === activeEmail && email.metadata?.subject === activeTitle,
        { description: 'active recipient control e-mail' },
      )
      const captured = await listCapturedSystemEmails(request, token)
      expect(
        captured.filter((email) => email.metadata?.to === inactiveEmail || email.metadata?.subject === inactiveTitle),
        'a deactivated recipient must not be e-mailed',
      ).toEqual([])
    } finally {
      await deleteNotificationsByType(scope.tenantId, [type])
      await deleteUserIfExists(request, token, activeUserId)
      await deleteUserIfExists(request, token, inactiveUserId)
    }
  })
})
