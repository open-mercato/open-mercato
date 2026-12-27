import { randomUUID } from 'node:crypto'
import { withClient, type IntegrationDbClient } from '@open-mercato/core/helpers/integration/dbFixtures'

export const DAILY_LIMIT_NAME = 'externalEmailDailyRecipientLimit'
export const BUDGET_LEASES_NAME = 'qaExternalEmailBudgetLeases'

/** Longer than any test timeout, so only the lease of a killed run can expire. */
const LEASE_TTL_MS = 30 * 60_000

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

/**
 * Raises the tenant's external email budget and returns the lease id to release.
 *
 * Several integration runs may share a tenant. The first lease records the daily limit and the hourly
 * counters, later leases join it, and only the last release restores them. The state lives next to the
 * limit in `module_configs`, so a killed run's lease expires and the next run still restores the original.
 */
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
    // The per-user hourly window (20 sends) is shared by every spec that sends as admin.
    await clearWindows(client, tenantId)
  })
  return leaseId
}

/** Ends one lease and restores the original limit and hourly counters when no other live lease remains. */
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
