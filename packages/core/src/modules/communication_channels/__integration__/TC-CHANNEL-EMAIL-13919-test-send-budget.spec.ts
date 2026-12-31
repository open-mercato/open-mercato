import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { hashForLookup } from '@open-mercato/shared/lib/encryption/aes'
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
import { withClient, type IntegrationDbClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'
import {
  clearCapturedSystemEmails,
  deleteChannelIfExists,
  isChannelSeedingAvailable,
  listCapturedSystemEmails,
  seedConnectedChannel,
  seedSystemEmailChannel,
} from '@open-mercato/core/helpers/integration/communicationChannelsFixtures'
import { deleteGeneralEntityIfExists, expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = {
  description: 'Regression coverage for #13919 (external email budget and operator-credential restriction on channel test-send)',
  dependsOnModules: ['communication_channels', 'messages'],
}

const DAILY_LIMIT_CONFIG = 'externalEmailDailyRecipientLimit'
const TEST_SEND_FEATURES = ['messages.*', 'communication_channels.*', 'configs.*']

async function clearBudgetLedger(client: IntegrationDbClient, tenantId: string) {
  await client.query('delete from message_external_email_windows where tenant_id = $1', [tenantId])
  await client.query('delete from message_external_recipient_days where tenant_id = $1', [tenantId])
}

async function readBudgetLedger(tenantId: string) {
  return withClient(async (client) => {
    const recipients = await client.query<{ recipient_hash: string }>(
      'select recipient_hash from message_external_recipient_days where tenant_id = $1 order by utc_day, recipient_hash',
      [tenantId],
    )
    const windows = await client.query<{ scope: string; subject_id: string; count: number }>(
      `select scope, subject_id, count from message_external_email_windows
       where tenant_id = $1 order by scope, subject_id, window_start`,
      [tenantId],
    )
    return { recipients: recipients.rows, windows: windows.rows }
  })
}

async function deleteMessageSafely(request: APIRequestContext, token: string, messageId: string) {
  try {
    await apiRequest(request, 'DELETE', `/api/messages/${messageId}`, { token })
  } catch {
    // Best-effort teardown so subsequent cleanup still runs.
  }
}

async function createIsolatedTenantFixture(request: APIRequestContext) {
  const ownerToken = await getAuthToken(request, 'superadmin')
  const stamp = randomUUID()
  const tenantResponse = await apiRequest(request, 'POST', '/api/directory/tenants', {
    token: ownerToken,
    data: { name: `QA test-send budget ${stamp}` },
  })
  expect(tenantResponse.status()).toBe(201)
  const tenantId = expectId((await readJsonSafe<{ id?: string }>(tenantResponse))?.id, 'Fixture tenant id')

  let organizationId: string | null = null
  let roleId: string | null = null
  let userId: string | null = null
  const configId = randomUUID()

  const cleanup = async () => {
    try {
      await withClient(async (client) => {
        await client.query('begin')
        try {
          await clearBudgetLedger(client, tenantId)
          if (organizationId) {
            await client.query(
              'delete from integration_credentials where tenant_id = $1 and organization_id = $2',
              [tenantId, organizationId],
            )
          }
          await client.query(
            `delete from module_configs where id = $1 and tenant_id = $2 and module_id = 'messages'
             and name = $3 and organization_id is null`,
            [configId, tenantId, DAILY_LIMIT_CONFIG],
          )
          await client.query('commit')
        } catch (error) {
          await client.query('rollback')
          throw error
        }
      })
    } finally {
      if (userId) await deleteUserIfExists(request, ownerToken, userId)
      if (roleId) await deleteRoleIfExists(request, ownerToken, roleId)
      if (organizationId) await deleteOrganizationIfExists(request, ownerToken, organizationId)
      await deleteGeneralEntityIfExists(request, ownerToken, '/api/directory/tenants', tenantId)
    }
  }

  try {
    organizationId = await createOrganizationFixture(request, ownerToken, {
      name: `QA test-send budget org ${stamp}`,
      tenantId,
    })
    const roleName = `qa-test-send-budget-${stamp}`
    const email = `${roleName}@example.test`
    const password = `TestSend-${randomUUID()}!`
    roleId = await createRoleFixture(request, ownerToken, { name: roleName, tenantId })
    await setRoleAclFeatures(request, ownerToken, {
      roleId,
      features: TEST_SEND_FEATURES,
      organizations: [organizationId],
    })
    userId = await createUserFixture(request, ownerToken, {
      email,
      password,
      organizationId,
      roles: [roleName],
    })
    const token = await getAuthToken(request, email, password)
    // Call at most once per fixture tenant BEFORE any request reads module config
    // so ModuleConfigService's 60s cache never holds a stale value.
    const setDailyLimit = async (limit: number) => {
      await withClient(async (client) => {
        await client.query(
          `insert into module_configs (id, module_id, name, value_json, tenant_id, organization_id, created_at, updated_at)
           values ($1, 'messages', $2, to_jsonb($3::int), $4, null, now(), now())`,
          [configId, DAILY_LIMIT_CONFIG, limit, tenantId],
        )
      })
    }
    return {
      tenantId,
      organizationId,
      userId,
      email,
      token,
      setDailyLimit,
      cleanup,
    }
  } catch (error) {
    await cleanup()
    throw error
  }
}

test.describe('TC-CHANNEL-EMAIL-13919: channel test-send enforces external email budget and operator-credential policy', () => {
  let fixture: Awaited<ReturnType<typeof createIsolatedTenantFixture>> | null = null
  let seedingEnabled = false
  let connectedChannelId: string | null = null
  let systemChannelId: string | null = null
  let chatChannelId: string | null = null
  let createdMessageIds: string[] = []
  let stamp = ''

  test.beforeEach(async ({ request }) => {
    test.slow()
    fixture = null
    seedingEnabled = false
    connectedChannelId = null
    systemChannelId = null
    chatChannelId = null
    createdMessageIds = []
    stamp = `${Date.now()}-${randomUUID().slice(0, 8)}`
    fixture = await createIsolatedTenantFixture(request)
    const seedingAvailable = await isChannelSeedingAvailable(request, fixture.token)
    test.skip(!seedingAvailable, 'OM_ENABLE_TEST_CHANNEL_SEEDING is not enabled.')
    seedingEnabled = true
    await clearCapturedSystemEmails(request, fixture.token)
  })

  test.afterEach(async ({ request }) => {
    if (!fixture) return
    try {
      for (const messageId of createdMessageIds) {
        await deleteMessageSafely(request, fixture.token, messageId)
      }
      if (seedingEnabled) {
        await drainIntegrationQueue('events')
        await drainIntegrationQueue('messages-email')
        await clearCapturedSystemEmails(request, fixture.token)
      }
    } finally {
      try {
        await deleteChannelIfExists(request, fixture.token, connectedChannelId)
        await deleteChannelIfExists(request, fixture.token, chatChannelId)
        if (systemChannelId) {
          const res = await apiRequest(
            request,
            'DELETE',
            `/api/communication_channels/admin/channels/${systemChannelId}`,
            { token: fixture.token },
          )
          expect(res.ok(), 'Delete fixture system email channel').toBe(true)
        }
      } finally {
        await fixture.cleanup()
      }
    }
  })

  test('enforces the daily external recipient limit on repeated test-send and blocks subsequent POST /api/messages', async ({
    request,
  }) => {
    if (!fixture) throw new Error('[internal] Missing fixture')
    await fixture.setDailyLimit(2)

    systemChannelId = await seedSystemEmailChannel(request, fixture.token)
    connectedChannelId = await seedConnectedChannel(request, fixture.token, {
      displayName: `QA test-send budget ${stamp}`,
      externalIdentifier: `qa-test-send-${stamp}@test-seed.local`,
    })
    const testSendPath = `/api/communication_channels/channels/${encodeURIComponent(connectedChannelId)}/test-send`

    const firstRecipient = `qa-ts-first-${stamp}@example.test`
    const secondRecipient = `qa-ts-second-${stamp}@example.test`
    const thirdRecipient = `qa-ts-third-${stamp}@example.test`
    const fourthRecipient = `qa-ts-fourth-${stamp}@example.test`

    const first = await apiRequest(request, 'POST', testSendPath, {
      token: fixture.token,
      data: { to: firstRecipient, subject: `Test send 1 ${stamp}`, body: 'First probe' },
    })
    expect(first.status()).toBe(200)

    // Repeat to same address (different case) does not consume a second daily slot.
    const repeatSame = await apiRequest(request, 'POST', testSendPath, {
      token: fixture.token,
      data: { to: firstRecipient.toUpperCase(), subject: `Test send repeat ${stamp}`, body: 'Repeat probe' },
    })
    expect(repeatSame.status()).toBe(200)

    const second = await apiRequest(request, 'POST', testSendPath, {
      token: fixture.token,
      data: { to: secondRecipient, subject: `Test send 2 ${stamp}`, body: 'Second probe' },
    })
    expect(second.status()).toBe(200)

    // Third distinct recipient hits the daily cap with 429 and is not delivered.
    const third = await apiRequest(request, 'POST', testSendPath, {
      token: fixture.token,
      data: { to: thirdRecipient, subject: `Test send blocked ${stamp}`, body: 'Blocked probe' },
    })
    expect(third.status()).toBe(429)
    expect(Number(third.headers()['retry-after'])).toBeGreaterThan(0)

    // Control: POST /api/messages sees the exact same exhausted tenant budget.
    const controlMessage = await apiRequest(request, 'POST', '/api/messages', {
      token: fixture.token,
      data: {
        visibility: 'public',
        externalEmail: fourthRecipient,
        recipients: [],
        subject: `Control message blocked ${stamp}`,
        body: 'Must also be blocked by shared daily budget.',
        sendViaEmail: true,
      },
    })
    expect(controlMessage.status()).toBe(429)

    const ledger = await readBudgetLedger(fixture.tenantId)
    expect(ledger.recipients.map((row) => row.recipient_hash).sort()).toEqual(
      [firstRecipient, secondRecipient]
        .map((email) => hashForLookup(email, 'messages.external_recipient'))
        .sort(),
    )
    expect(ledger.windows).toEqual([
      { scope: 'tenant', subject_id: fixture.tenantId, count: 3 },
      { scope: 'user', subject_id: fixture.userId, count: 3 },
    ])

    const captured = await listCapturedSystemEmails(request, fixture.token)
    expect(captured.some((entry) => entry.metadata?.to === thirdRecipient)).toBe(false)
    expect(captured.some((entry) => entry.metadata?.to === fourthRecipient)).toBe(false)
  })

  test('blocks channel test-send with 429 when POST /api/messages already exhausted the daily limit', async ({
    request,
  }) => {
    if (!fixture) throw new Error('[internal] Missing fixture')
    await fixture.setDailyLimit(1)

    systemChannelId = await seedSystemEmailChannel(request, fixture.token)
    connectedChannelId = await seedConnectedChannel(request, fixture.token, {
      displayName: `QA reverse budget ${stamp}`,
      externalIdentifier: `qa-reverse-budget-${stamp}@test-seed.local`,
    })
    const testSendPath = `/api/communication_channels/channels/${encodeURIComponent(connectedChannelId)}/test-send`

    const msgRes = await apiRequest(request, 'POST', '/api/messages', {
      token: fixture.token,
      data: {
        visibility: 'public',
        externalEmail: `qa-msg-first-${stamp}@example.test`,
        recipients: [],
        subject: `Message consumes cap ${stamp}`,
        body: 'Consumes the single daily slot.',
        sendViaEmail: true,
      },
    })
    expect(msgRes.status()).toBe(201)
    const msgBody = await readJsonSafe<{ id?: string }>(msgRes)
    if (msgBody?.id) createdMessageIds.push(msgBody.id)

    const blockedRecipient = `qa-ts-after-msg-${stamp}@example.test`
    const testSendAfterMsg = await apiRequest(request, 'POST', testSendPath, {
      token: fixture.token,
      data: { to: blockedRecipient, subject: `Blocked after message ${stamp}`, body: 'Blocked' },
    })
    expect(testSendAfterMsg.status()).toBe(429)
    expect(Number(testSendAfterMsg.headers()['retry-after'])).toBeGreaterThan(0)

    await drainIntegrationQueue('events')
    await drainIntegrationQueue('messages-email')
    const captured = await listCapturedSystemEmails(request, fixture.token)
    expect(captured.some((entry) => entry.metadata?.to === blockedRecipient)).toBe(false)
  })

  test('restricts operator-credential system email channel test-send to the caller own address and preserves non-email controls', async ({
    request,
  }) => {
    if (!fixture) throw new Error('[internal] Missing fixture')
    await fixture.setDailyLimit(1)

    systemChannelId = await seedSystemEmailChannel(request, fixture.token, {
      displayName: `QA operator system ${stamp}`,
      externalIdentifier: `operator-${stamp}@test-seed.local`,
    })
    const systemTestSendPath = `/api/communication_channels/channels/${encodeURIComponent(systemChannelId)}/test-send`

    // Third-party recipient is rejected with 403 and does not consume budget or deliver.
    const thirdParty = `victim-${stamp}@example.test`
    const denied = await apiRequest(request, 'POST', systemTestSendPath, {
      token: fixture.token,
      data: { to: thirdParty, subject: `Denied operator probe ${stamp}`, body: 'Should be blocked' },
    })
    expect(denied.status()).toBe(403)
    expect(await readBudgetLedger(fixture.tenantId)).toEqual({ recipients: [], windows: [] })
    const afterDenied = await listCapturedSystemEmails(request, fixture.token)
    expect(afterDenied.some((entry) => entry.metadata?.to === thirdParty)).toBe(false)

    // Invalid recipient still returns 422 without consuming budget.
    const invalid = await apiRequest(request, 'POST', systemTestSendPath, {
      token: fixture.token,
      data: { to: 'not-an-email', subject: 'Invalid', body: 'Invalid' },
    })
    expect(invalid.status()).toBe(422)
    expect(await readBudgetLedger(fixture.tenantId)).toEqual({ recipients: [], windows: [] })

    // Caller's own email (case-insensitive) succeeds and consumes external email budget.
    const allowed = await apiRequest(request, 'POST', systemTestSendPath, {
      token: fixture.token,
      data: { to: fixture.email.toUpperCase(), subject: `Allowed self probe ${stamp}`, body: 'Self test' },
    })
    expect(allowed.status()).toBe(200)
    const afterAllowed = await readBudgetLedger(fixture.tenantId)
    expect(afterAllowed.recipients).toEqual([
      { recipient_hash: hashForLookup(fixture.email, 'messages.external_recipient') },
    ])
    expect(afterAllowed.windows).toEqual([
      { scope: 'tenant', subject_id: fixture.tenantId, count: 1 },
      { scope: 'user', subject_id: fixture.userId, count: 1 },
    ])

    // Control: provider-native chat channel test-send still succeeds even after email budget is exhausted.
    chatChannelId = await seedConnectedChannel(request, fixture.token, {
      displayName: `QA chat control ${stamp}`,
      providerFlavor: 'chat',
    })
    const chatResponse = await apiRequest(
      request,
      'POST',
      `/api/communication_channels/channels/${encodeURIComponent(chatChannelId)}/test-send`,
      { token: fixture.token, data: { to: '1534331920463433771', body: 'Chat smoke test' } },
    )
    expect(chatResponse.status()).toBe(200)
  })
})
