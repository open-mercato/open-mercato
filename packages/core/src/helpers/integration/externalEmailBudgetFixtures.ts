import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from './api'
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from './authFixtures'
import { withClient, type IntegrationDbClient } from './dbFixtures'
import { deleteGeneralEntityIfExists, expectId, getTokenScope, readJsonSafe } from './generalFixtures'

const DAILY_LIMIT_NAME = 'externalEmailDailyRecipientLimit'
const BUDGET_LEASES_NAME = 'qaExternalEmailBudgetLeases'
const LEASE_TTL_MS = 30 * 60_000
const DEFAULT_SENDER_FEATURES = ['messages.*', 'communication_channels.*', 'customers.*', 'configs.*', 'attachments.view']

type LeaseState = {
  previousLimit: { exists: boolean; value: unknown }
  previousWindows: Array<Record<string, unknown>>
  leases: Record<string, number>
}

async function inTenantTransaction<T>(tenantId: string, run: (client: IntegrationDbClient) => Promise<T>): Promise<T> {
  return withClient(async (client) => {
    await client.query('begin')
    try {
      await client.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [`qa_external_email_budget:${tenantId}`])
      const result = await run(client)
      await client.query('commit')
      return result
    } catch (error) {
      await client.query('rollback')
      throw error
    }
  })
}

async function readConfig(client: IntegrationDbClient, tenantId: string, name: string) {
  const result = await client.query<{ value_json: unknown }>(
    `select value_json from module_configs where tenant_id = $1 and module_id = 'messages' and name = $2`,
    [tenantId, name],
  )
  return result.rows.length > 0
    ? { exists: true, value: result.rows[0].value_json }
    : { exists: false, value: null }
}

async function writeConfig(client: IntegrationDbClient, tenantId: string, name: string, value: unknown): Promise<void> {
  await client.query(
    `insert into module_configs (id, module_id, name, value_json, tenant_id, organization_id, created_at, updated_at)
     values ($1, 'messages', $2, $3::jsonb, $4, null, now(), now())
     on conflict (module_id, name, tenant_id) where tenant_id is not null
     do update set value_json = excluded.value_json, updated_at = now()`,
    [randomUUID(), name, JSON.stringify(value), tenantId],
  )
}

async function deleteConfig(client: IntegrationDbClient, tenantId: string, name: string): Promise<void> {
  await client.query(
    `delete from module_configs where tenant_id = $1 and module_id = 'messages' and name = $2`,
    [tenantId, name],
  )
}

async function clearWindows(client: IntegrationDbClient, tenantId: string): Promise<void> {
  await client.query('delete from message_external_email_windows where tenant_id = $1', [tenantId])
}

async function clearLedger(client: IntegrationDbClient, tenantId: string): Promise<void> {
  await client.query('delete from message_external_email_windows where tenant_id = $1', [tenantId])
  await client.query('delete from message_external_recipient_days where tenant_id = $1', [tenantId])
}

export async function acquireRaisedEmailBudget(tenantId: string, limit: number, ttlMs = LEASE_TTL_MS): Promise<string> {
  const leaseId = randomUUID()
  await inTenantTransaction(tenantId, async (client) => {
    const stored = await readConfig(client, tenantId, BUDGET_LEASES_NAME)
    const current = await readConfig(client, tenantId, DAILY_LIMIT_NAME)
    let state = stored.value as LeaseState | null
    if (!state) {
      const windows = await client.query<{ row: Record<string, unknown> }>(
        'select to_jsonb(w) as row from message_external_email_windows w where tenant_id = $1',
        [tenantId],
      )
      state = { previousLimit: current, previousWindows: windows.rows.map(({ row }) => row), leases: {} }
    }
    const joinedLimit = stored.exists && typeof current.value === 'number' ? Math.max(current.value, limit) : limit
    state.leases[leaseId] = Date.now() + ttlMs
    await writeConfig(client, tenantId, BUDGET_LEASES_NAME, state)
    await writeConfig(client, tenantId, DAILY_LIMIT_NAME, joinedLimit)
    await clearWindows(client, tenantId)
  })
  return leaseId
}

export async function releaseRaisedEmailBudget(tenantId: string, leaseId: string): Promise<void> {
  await inTenantTransaction(tenantId, async (client) => {
    const state = (await readConfig(client, tenantId, BUDGET_LEASES_NAME)).value as LeaseState | null
    if (!state) return
    const now = Date.now()
    const live = Object.entries(state.leases).filter(([id, expiresAt]) => id !== leaseId && expiresAt > now)
    if (live.length > 0) {
      await writeConfig(client, tenantId, BUDGET_LEASES_NAME, { ...state, leases: Object.fromEntries(live) })
      return
    }
    if (state.previousLimit.exists) await writeConfig(client, tenantId, DAILY_LIMIT_NAME, state.previousLimit.value)
    else await deleteConfig(client, tenantId, DAILY_LIMIT_NAME)
    await clearWindows(client, tenantId)
    await client.query(
      `insert into message_external_email_windows
       select * from jsonb_populate_recordset(null::message_external_email_windows, $1::jsonb)
       on conflict do nothing`,
      [JSON.stringify(state.previousWindows)],
    )
    await deleteConfig(client, tenantId, BUDGET_LEASES_NAME)
  })
}

export function useRaisedExternalEmailBudget(limit = 1000): void {
  let restore: (() => Promise<void>) | null = null
  const purgeCache = async (request: APIRequestContext, token: string) => {
    const response = await apiRequest(request, 'POST', '/api/configs/cache', { token, data: { action: 'purgeAll' } })
    expect(response.ok(), 'module config cache purge').toBeTruthy()
  }

  test.beforeEach(async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const { tenantId } = getTokenScope(token)
    const leaseId = await acquireRaisedEmailBudget(tenantId, limit)
    restore = async () => {
      await releaseRaisedEmailBudget(tenantId, leaseId)
      await purgeCache(request, token)
    }
    await purgeCache(request, token)
  })

  test.afterEach(async () => {
    const run = restore
    restore = null
    if (run) await run()
  })
}

export async function readEmailBudgetLedger(tenantId: string) {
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

export async function deleteEmailBudgetSystemChannel(
  request: APIRequestContext,
  token: string,
  channelId: string | null,
): Promise<void> {
  if (!channelId) return
  const response = await apiRequest(request, 'DELETE', `/api/communication_channels/admin/channels/${channelId}`, { token })
  expect(response.ok(), 'Delete the fixture system email channel').toBe(true)
}

export async function createEmailBudgetFixture(request: APIRequestContext, loginRequest = request) {
  const ownerToken = await getAuthToken(request, 'superadmin')
  const stamp = randomUUID()
  const organizationIds: string[] = []
  const roleIds: string[] = []
  const userIds: string[] = []

  const response = await apiRequest(request, 'POST', '/api/directory/tenants', {
    token: ownerToken,
    data: { name: `QA email budget ${stamp}` },
  })
  expect(response.status()).toBe(201)
  const tenantId = expectId((await readJsonSafe<{ id?: string }>(response))?.id, 'Email budget tenant')

  const createOrganization = async () => {
    const organizationId = await createOrganizationFixture(request, ownerToken, {
      name: `QA email budget ${stamp} ${organizationIds.length + 1}`,
      tenantId,
    })
    organizationIds.push(organizationId)
    return organizationId
  }

  const createActor = async (organizationId: string, features = DEFAULT_SENDER_FEATURES, authRequest = request) => {
    const actorStamp = randomUUID()
    const roleName = `qa-email-budget-${actorStamp}`
    const email = `${roleName}@example.test`
    const password = `Budget-${randomUUID()}!`
    const roleId = await createRoleFixture(request, ownerToken, { name: roleName, tenantId })
    roleIds.push(roleId)
    await setRoleAclFeatures(request, ownerToken, { roleId, features, organizations: [organizationId] })
    const userId = await createUserFixture(request, ownerToken, { email, password, organizationId, roles: [roleName] })
    userIds.push(userId)
    const token = await getAuthToken(authRequest, email, password)
    return { token, userId }
  }

  const setDailyLimit = async (limit: number) => {
    await withClient(async (client) => {
      await client.query(
        `insert into module_configs (id, module_id, name, value_json, tenant_id, organization_id, created_at, updated_at)
         values ($1, 'messages', $2, to_jsonb($3::int), $4, null, now(), now())`,
        [stamp, DAILY_LIMIT_NAME, limit, tenantId],
      )
    })
  }

  const cleanup = async () => {
    try {
      await withClient(async (client) => {
        await client.query('begin')
        try {
          await clearLedger(client, tenantId)
          await client.query(
            'delete from integration_credentials where tenant_id = $1 and organization_id = any($2::uuid[])',
            [tenantId, organizationIds],
          )
          await client.query(
            `delete from module_configs where id = $1 and tenant_id = $2 and module_id = 'messages'
             and name = $3 and organization_id is null`,
            [stamp, tenantId, DAILY_LIMIT_NAME],
          )
          await client.query('commit')
        } catch (error) {
          await client.query('rollback')
          throw error
        }
      })
      expect(await readEmailBudgetLedger(tenantId)).toEqual({ recipients: [], windows: [] })
    } finally {
      for (const userId of userIds) await deleteUserIfExists(request, ownerToken, userId)
      for (const roleId of roleIds) await deleteRoleIfExists(request, ownerToken, roleId)
      for (const organizationId of organizationIds) await deleteOrganizationIfExists(request, ownerToken, organizationId)
      await deleteGeneralEntityIfExists(request, ownerToken, '/api/directory/tenants', tenantId)
    }
  }

  try {
    const organizationId = await createOrganization()
    const actor = await createActor(organizationId, DEFAULT_SENDER_FEATURES, loginRequest)
    return {
      ...actor,
      tenantId,
      organizationId,
      createActor,
      createOrganization,
      setDailyLimit,
      clearLedger: () => withClient((client) => clearLedger(client, tenantId)),
      cleanup,
    }
  } catch (error) {
    await cleanup()
    throw error
  }
}
