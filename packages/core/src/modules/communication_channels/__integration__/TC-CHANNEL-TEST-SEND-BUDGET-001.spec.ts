import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import {
  deleteChannelIfExists,
  isChannelSeedingAvailable,
  seedConnectedChannel,
} from '@open-mercato/core/helpers/integration/communicationChannelsFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { deleteGeneralEntityIfExists, expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = {
  description: 'Test-send enforces external email budget for email channels while sparing non-email channels (#13915)',
  dependsOnModules: ['communication_channels', 'messages'],
}

const DAILY_LIMIT_CONFIG = 'externalEmailDailyRecipientLimit'

test.describe('TC-CHANNEL-TEST-SEND-BUDGET-001: test-send external email budget', () => {
  test('enforces daily external recipient budget on email test-send and leaves provider-native test-send unaffected', async ({
    request,
  }) => {
    test.slow()
    const ownerToken = await getAuthToken(request, 'superadmin')
    const seedingAvailable = await isChannelSeedingAvailable(request, ownerToken)
    test.skip(
      !seedingAvailable,
      'OM_ENABLE_TEST_CHANNEL_SEEDING is not enabled in this environment; cannot seed connected channels.',
    )

    const stamp = randomUUID()
    let tenantId: string | null = null
    let organizationId: string | null = null
    let roleId: string | null = null
    let userId: string | null = null
    let actorToken: string | null = null
    let emailChannelId: string | null = null
    let chatChannelId: string | null = null

    try {
      const tenantRes = await apiRequest(request, 'POST', '/api/directory/tenants', {
        token: ownerToken,
        data: { name: `QA test-send budget ${stamp}` },
      })
      expect(tenantRes.status()).toBe(201)
      tenantId = expectId((await readJsonSafe<{ id?: string }>(tenantRes))?.id, 'Budget test tenant')

      organizationId = await createOrganizationFixture(request, ownerToken, {
        name: `QA test-send budget org ${stamp}`,
        tenantId,
      })

      const roleName = `qa-test-send-budget-${stamp}`
      const email = `${roleName}@example.test`
      const password = `Budget-${randomUUID()}!`
      roleId = await createRoleFixture(request, ownerToken, { name: roleName, tenantId })
      await setRoleAclFeatures(request, ownerToken, {
        roleId,
        features: ['communication_channels.*', 'messages.*', 'configs.*'],
        organizations: [organizationId],
      })
      userId = await createUserFixture(request, ownerToken, {
        email,
        password,
        organizationId,
        roles: [roleName],
      })
      actorToken = await getAuthToken(request, email, password)

      await withClient(async (client) => {
        await client.query(
          `insert into module_configs (id, module_id, name, value_json, tenant_id, organization_id, created_at, updated_at)
           values ($1, 'messages', $2, to_jsonb(1::int), $3, null, now(), now())`,
          [stamp, DAILY_LIMIT_CONFIG, tenantId],
        )
      })

      emailChannelId = await seedConnectedChannel(request, actorToken, {
        displayName: `TC-CHANNEL-TEST-SEND-BUDGET email ${stamp}`,
        externalIdentifier: `budget-email-${stamp}@test-seed.local`,
      })
      chatChannelId = await seedConnectedChannel(request, actorToken, {
        displayName: `TC-CHANNEL-TEST-SEND-BUDGET chat ${stamp}`,
        providerFlavor: 'chat',
      })

      const emailPath = `/api/communication_channels/channels/${encodeURIComponent(emailChannelId)}/test-send`
      const firstRecipient = `first-${stamp}@example.test`
      const secondRecipient = `second-${stamp}@example.test`

      const first = await apiRequest(request, 'POST', emailPath, {
        token: actorToken,
        data: { to: firstRecipient, subject: 'Budget probe 1', body: 'Allowed within daily limit' },
      })
      expect(first.status(), 'first external recipient is within daily budget').toBe(200)

      const second = await apiRequest(request, 'POST', emailPath, {
        token: actorToken,
        data: { to: secondRecipient, subject: 'Budget probe 2', body: 'Must be rate limited' },
      })
      expect(second.status(), 'second distinct external recipient exceeds daily budget').toBe(429)
      const secondBody = await readJsonSafe<{ error?: string }>(second)
      expect(secondBody?.error).toMatch(/daily external recipient limit/i)

      // Control: non-email channel is not billed against the external email budget.
      const chatPath = `/api/communication_channels/channels/${encodeURIComponent(chatChannelId)}/test-send`
      const chatResponse = await apiRequest(request, 'POST', chatPath, {
        token: actorToken,
        data: { to: '1534331920463433771', body: 'Non-email control' },
      })
      expect(chatResponse.status(), 'non-email channel test-send stays 200').toBe(200)
    } finally {
      await deleteChannelIfExists(request, actorToken, emailChannelId)
      await deleteChannelIfExists(request, actorToken, chatChannelId)
      if (tenantId) {
        await withClient(async (client) => {
          await client.query('delete from message_external_email_windows where tenant_id = $1', [tenantId])
          await client.query('delete from message_external_recipient_days where tenant_id = $1', [tenantId])
          await client.query('delete from integration_credentials where tenant_id = $1', [tenantId])
          await client.query(
            `delete from module_configs where id = $1 and tenant_id = $2 and module_id = 'messages' and name = $3`,
            [stamp, tenantId, DAILY_LIMIT_CONFIG],
          )
        })
      }
      await deleteUserIfExists(request, ownerToken, userId)
      await deleteRoleIfExists(request, ownerToken, roleId)
      await deleteOrganizationIfExists(request, ownerToken, organizationId)
      if (tenantId) {
        await deleteGeneralEntityIfExists(request, ownerToken, '/api/directory/tenants', tenantId)
      }
    }
  })
})
