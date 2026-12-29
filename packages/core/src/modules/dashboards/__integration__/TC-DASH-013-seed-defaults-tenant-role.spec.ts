import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import type { EntityManager } from '@mikro-orm/postgresql'
import { resolveAppRoot } from '@open-mercato/core/helpers/integration/appRoot'
import { importFromAppRuntime } from '@open-mercato/core/helpers/integration/appRuntime'
import { withNextRuntime } from '@open-mercato/core/helpers/integration/nextRuntime'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

const ROLE_NAMES = ['admin', 'employee', 'superadmin']
const ANALYTICS_WIDGET_ID = 'dashboards.analytics.revenueKpi'

type TenantFixture = { tenantId: string; organizationId: string }

type RoleWidgetRow = { roleName: string; roleTenantId: string; widgetIds: string[] }

type RoleWidgetsResponse = {
  widgetIds?: string[]
  hasCustom?: boolean
  scope?: { tenantId: string | null; organizationId: string | null }
}

async function loadDashboardsRuntime() {
  return withNextRuntime(async () => {
    const { bootstrapFromAppRoot } = await importFromAppRuntime<typeof import('@open-mercato/shared/lib/bootstrap/dynamicLoader')>('@open-mercato/shared/lib/bootstrap/dynamicLoader')
    const { modules } = await bootstrapFromAppRoot(resolveAppRoot())
    const dashboards = modules.find((module) => module.id === 'dashboards')
    expect(dashboards, 'the dashboards module must be registered in this app').toBeTruthy()
    const { createRequestContainer } = await importFromAppRuntime<typeof import('@open-mercato/shared/lib/di/container')>('@open-mercato/shared/lib/di/container')
    const { ensureRoles } = await importFromAppRuntime<typeof import('@open-mercato/core/modules/auth/lib/setup-app')>('@open-mercato/core/modules/auth/lib/setup-app')
    return { setup: dashboards!.setup, createRequestContainer, ensureRoles }
  })
}

async function createTenantFixture(label: string): Promise<TenantFixture> {
  return withClient(async (client) => {
    const tenant = await client.query<{ id: string }>(
      `INSERT INTO tenants (name, is_active, created_at, updated_at)
       VALUES ($1, true, now(), now()) RETURNING id`,
      [label],
    )
    const tenantId = tenant.rows[0].id
    const organization = await client.query<{ id: string }>(
      `INSERT INTO organizations (tenant_id, name, is_active, depth, created_at, updated_at)
       VALUES ($1, $2, true, 0, now(), now()) RETURNING id`,
      [tenantId, `${label} org`],
    )
    return { tenantId, organizationId: organization.rows[0].id }
  })
}

async function dropTenantFixture(fixture: TenantFixture | null): Promise<void> {
  if (!fixture) return
  await withClient(async (client) => {
    await client.query('DELETE FROM dashboard_role_widgets WHERE tenant_id = $1', [fixture.tenantId])
    await client.query(
      'DELETE FROM dashboard_role_widgets WHERE role_id IN (SELECT id FROM roles WHERE tenant_id = $1)',
      [fixture.tenantId],
    )
    await client.query(
      'DELETE FROM role_acls WHERE role_id IN (SELECT id FROM roles WHERE tenant_id = $1)',
      [fixture.tenantId],
    )
    await client.query('DELETE FROM roles WHERE tenant_id = $1', [fixture.tenantId])
    await client.query('DELETE FROM organizations WHERE tenant_id = $1', [fixture.tenantId])
    await client.query('DELETE FROM tenants WHERE id = $1', [fixture.tenantId])
  })
}

async function readRoleWidgetRows(fixture: TenantFixture): Promise<RoleWidgetRow[]> {
  return withClient(async (client) => {
    const result = await client.query<{ role_name: string; role_tenant_id: string; widget_ids_json: unknown }>(
      `SELECT r.name AS role_name, r.tenant_id::text AS role_tenant_id, w.widget_ids_json
         FROM dashboard_role_widgets w
         JOIN roles r ON r.id = w.role_id
        WHERE w.tenant_id = $1 AND w.organization_id = $2 AND w.deleted_at IS NULL
        ORDER BY r.name`,
      [fixture.tenantId, fixture.organizationId],
    )
    return result.rows.map((row) => {
      const raw = typeof row.widget_ids_json === 'string' ? JSON.parse(row.widget_ids_json) : row.widget_ids_json
      return {
        roleName: row.role_name,
        roleTenantId: row.role_tenant_id,
        widgetIds: Array.isArray(raw) ? raw.map(String) : [],
      }
    })
  })
}

async function countRowsReferencingRolesOf(fixture: TenantFixture): Promise<number> {
  return withClient(async (client) => {
    const result = await client.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM dashboard_role_widgets
        WHERE role_id IN (SELECT id FROM roles WHERE tenant_id = $1)`,
      [fixture.tenantId],
    )
    return Number(result.rows[0]?.count ?? '-1')
  })
}

async function readRoleId(fixture: TenantFixture, roleName: string): Promise<string> {
  return withClient(async (client) => {
    const result = await client.query<{ id: string }>(
      'SELECT id FROM roles WHERE tenant_id = $1 AND name = $2',
      [fixture.tenantId, roleName],
    )
    return result.rows[0]?.id ?? ''
  })
}

/**
 * TC-DASH-013 — the dashboards tenant-setup hook seeds default widgets onto the new tenant's own
 * roles.
 *
 * Every tenant owns roles named `superadmin`, `admin` and `employee`. The seeding used to look a
 * role up by name alone, so on any instance with more than one tenant it attached the new tenant's
 * default widgets to another tenant's same-named role. The new tenant then had no role-widget rows
 * of its own, and the follow-up `seedDefaults` analytics append skipped it for the same reason.
 *
 * The hooks run in-process against two fresh tenants, as TC-EXAMPLE-010 does, because the full
 * initializer would mask which hook wrote what. Self-contained: both tenants and everything seeded
 * for them are removed in `finally`.
 */
test.describe('TC-DASH-013: dashboards tenant setup seeds widgets onto the tenant\'s own roles', () => {
  let runtime: Awaited<ReturnType<typeof loadDashboardsRuntime>>

  test.beforeAll(async () => {
    runtime = await loadDashboardsRuntime()
  })

  test('onTenantCreated and seedDefaults scope role lookups to the new tenant', async ({ request }) => {
    const onTenantCreated = runtime.setup?.onTenantCreated
    const seedDefaults = runtime.setup?.seedDefaults
    expect(onTenantCreated, 'dashboards must declare onTenantCreated').toBeTruthy()
    expect(seedDefaults, 'dashboards must declare seedDefaults').toBeTruthy()

    const suffix = randomUUID().slice(0, 8)
    let first: TenantFixture | null = null
    let second: TenantFixture | null = null

    try {
      first = await createTenantFixture(`TC-DASH-013 first ${suffix}`)
      second = await createTenantFixture(`TC-DASH-013 second ${suffix}`)

      const container = await runtime.createRequestContainer()
      const em = container.resolve<EntityManager>('em')
      await runtime.ensureRoles(em.fork(), { tenantId: first.tenantId })
      await runtime.ensureRoles(em.fork(), { tenantId: second.tenantId })

      await onTenantCreated!({ em: em.fork(), tenantId: second.tenantId, organizationId: second.organizationId })

      const seeded = await readRoleWidgetRows(second)
      expect(seeded.map((row) => row.roleName), 'one row per default role of the new tenant').toEqual(ROLE_NAMES)
      for (const row of seeded) {
        expect(row.roleTenantId, `the ${row.roleName} row must reference the new tenant's own role`).toBe(second.tenantId)
      }
      expect(await countRowsReferencingRolesOf(first), 'no row is attached to the other tenant\'s roles').toBe(0)

      await seedDefaults!({ container, em: em.fork(), tenantId: second.tenantId, organizationId: second.organizationId })

      const employeeRow = (await readRoleWidgetRows(second)).find((row) => row.roleName === 'employee')
      expect(employeeRow?.widgetIds, 'seedDefaults appends analytics widgets to the tenant role').toContain(ANALYTICS_WIDGET_ID)

      const token = await getAuthToken(request, 'superadmin')
      const employeeRoleId = await readRoleId(second, 'employee')
      const query = new URLSearchParams({
        roleId: employeeRoleId,
        tenantId: second.tenantId,
        organizationId: second.organizationId,
      })
      const response = await apiRequest(request, 'GET', `/api/dashboards/roles/widgets?${query.toString()}`, { token })
      expect(response.status()).toBe(200)
      const body = await readJsonSafe<RoleWidgetsResponse>(response)
      expect(body?.hasCustom, 'the role-widgets API sees the seeded row').toBe(true)
      expect(body?.widgetIds ?? []).toContain(ANALYTICS_WIDGET_ID)
    } finally {
      await dropTenantFixture(second)
      await dropTenantFixture(first)
    }
  })

  test('a superadmin edits role widget defaults in the role tenant', async ({ request }) => {
    let fixture: TenantFixture | null = null
    try {
      fixture = await createTenantFixture(`TC-DASH-013 role widgets ${randomUUID()}`)
      const container = await runtime.createRequestContainer()
      const em = container.resolve<EntityManager>('em')
      await runtime.ensureRoles(em.fork(), { tenantId: fixture.tenantId })

      const token = await getAuthToken(request, 'superadmin')
      const roleId = await readRoleId(fixture, 'employee')
      expect(roleId).not.toBe('')
      const endpoint = '/api/dashboards/roles/widgets'
      const widgetIds = [ANALYTICS_WIDGET_ID]
      const save = await apiRequest(request, 'PUT', endpoint, { token, data: { roleId, widgetIds } })
      expect(save.status()).toBe(200)
      expect(await readJsonSafe<RoleWidgetsResponse>(save)).toMatchObject({ widgetIds })

      const query = new URLSearchParams({ roleId, tenantId: fixture.tenantId })
      const read = await apiRequest(request, 'GET', `${endpoint}?${query}`, { token })
      expect(read.status()).toBe(200)
      expect(await readJsonSafe<RoleWidgetsResponse>(read)).toMatchObject({
        widgetIds,
        scope: { tenantId: fixture.tenantId, organizationId: null },
      })
    } finally {
      await dropTenantFixture(fixture)
    }
  })
})
