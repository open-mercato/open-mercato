import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createUserFixture } from '@open-mercato/core/helpers/integration/authFixtures'
import { customerTestPassword } from '@open-mercato/core/helpers/integration/customerAccountsFixtures'
import { createOrganizationInDb, setUserAclInDb, withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = { dependsOnModules: ['wms', 'auth', 'directory', 'audit_logs', 'query_index'] }

type WarehouseListResponse = {
  items?: Array<{
    id?: string
    code?: string
    is_primary?: boolean
    organization_id?: string
    tenant_id?: string
  }>
}

test.describe('TC-WMS-14641: foreign-tenant organization write isolation on WMS configuration', () => {
  test('rejects warehouse and lot creates targeting another tenant organization and preserves victim primary warehouse and codes', async ({ request }) => {
    const rootToken = await getAuthToken(request, 'superadmin')
    const tenantT1 = randomUUID()
    const tenantT2 = randomUUID()
    const tenantIds = [tenantT1, tenantT2]
    const organizationIds: string[] = []
    const userIds: string[] = []
    const marker = `tc14641-${randomUUID().slice(0, 8)}`
    const password = customerTestPassword()

    async function createScopedUser(
      tenantId: string,
      organizationId: string,
      features: string[],
      organizations: string[] | null,
    ): Promise<string> {
      const email = `${marker}-${userIds.length}@example.com`
      const userId = await createUserFixture(request, rootToken, {
        email,
        password,
        organizationId,
        roles: [],
      })
      userIds.push(userId)
      await setUserAclInDb({ userId, tenantId, features, organizations })
      return getAuthToken(request, email, password)
    }

    try {
      await withClient(async (client) => {
        for (const tenantId of tenantIds) {
          await client.query(
            'insert into tenants (id, name, is_active, created_at, updated_at) values ($1, $2, true, now(), now())',
            [tenantId, marker],
          )
        }
      })

      const orgT1 = await createOrganizationInDb({ name: `${marker}-t1`, tenantId: tenantT1 })
      const orgT2 = await createOrganizationInDb({ name: `${marker}-t2`, tenantId: tenantT2 })
      const deletedOrgT2 = await createOrganizationInDb({ name: `${marker}-t2-deleted`, tenantId: tenantT2 })
      organizationIds.push(orgT1, orgT2, deletedOrgT2)
      await withClient((client) =>
        client.query('update organizations set deleted_at = now() where id = $1', [deletedOrgT2]),
      )

      const t1AdminToken = await createScopedUser(tenantT1, orgT1, ['wms.*'], null)
      const t2ManagerToken = await createScopedUser(
        tenantT2,
        orgT2,
        ['wms.view', 'wms.manage_warehouses', 'wms.manage_inventory'],
        null,
      )

      const t1PrimaryCode = `T1-PRIM-${marker.slice(-6).toUpperCase()}`
      const contestedCode = `T1-CODE-${marker.slice(-6).toUpperCase()}`
      const t2PrimaryCode = `T2-PRIM-${marker.slice(-6).toUpperCase()}`

      const t1PrimaryResponse = await apiRequest(request, 'POST', '/api/wms/warehouses', {
        token: t1AdminToken,
        headers: { Cookie: `om_selected_org=${orgT1}` },
        data: {
          organizationId: orgT1,
          name: 'T1 Primary Warehouse',
          code: t1PrimaryCode,
          isPrimary: true,
          isActive: true,
          addressLine1: '100 Main St',
          city: 'Krakow',
          postalCode: '31-147',
          country: 'PL',
        },
      })
      expect(t1PrimaryResponse.status(), 'T1 primary warehouse should be created').toBe(201)
      const t1PrimaryBody = await readJsonSafe<{ id?: string }>(t1PrimaryResponse)
      expect(t1PrimaryBody?.id, 'T1 primary warehouse response should include id').toBeTruthy()
      const t1PrimaryId = t1PrimaryBody!.id!

      // Attack 1: T2 unrestricted-org manager attempts to create a primary warehouse in T1's org
      const foreignPrimaryAttempt = await apiRequest(request, 'POST', '/api/wms/warehouses', {
        token: t2ManagerToken,
        headers: { Cookie: '' },
        data: {
          organizationId: orgT1,
          name: 'Attacker Primary',
          code: `ATK-P-${marker.slice(-6).toUpperCase()}`,
          isPrimary: true,
          isActive: true,
        },
      })
      expect(foreignPrimaryAttempt.status(), 'T2 must be denied creating a primary warehouse in T1 org').toBe(403)
      expect(await readJsonSafe<{ error?: string }>(foreignPrimaryAttempt)).toMatchObject({ error: 'Forbidden' })
      expect(foreignPrimaryAttempt.headers()['x-om-operation']).toBeUndefined()

      // Attack 2: T2 unrestricted-org manager attempts to squat a warehouse code in T1's org with isPrimary: false
      const foreignNonPrimaryAttempt = await apiRequest(request, 'POST', '/api/wms/warehouses', {
        token: t2ManagerToken,
        headers: { Cookie: '' },
        data: {
          organizationId: orgT1,
          name: 'Attacker Code Squat',
          code: contestedCode,
          isPrimary: false,
          isActive: true,
        },
      })
      expect(foreignNonPrimaryAttempt.status(), 'T2 must be denied creating a non-primary warehouse in T1 org').toBe(403)
      expect(await readJsonSafe<{ error?: string }>(foreignNonPrimaryAttempt)).toMatchObject({ error: 'Forbidden' })
      expect(foreignNonPrimaryAttempt.headers()['x-om-operation']).toBeUndefined()

      // Additional invalid org checks: deleted org in T2 and nonexistent UUID
      for (const invalidOrg of [deletedOrgT2, randomUUID()]) {
        const denied = await apiRequest(request, 'POST', '/api/wms/warehouses', {
          token: t2ManagerToken,
          headers: { Cookie: '' },
          data: {
            organizationId: invalidOrg,
            name: 'Invalid Org Warehouse',
            code: `INV-${randomUUID().slice(0, 6).toUpperCase()}`,
            isPrimary: false,
          },
        })
        expect(denied.status(), 'deleted or nonexistent organization must be rejected with 403').toBe(403)
      }

      // Sibling check: T2 attempts to create an inventory lot in T1's org
      const foreignLotAttempt = await apiRequest(request, 'POST', '/api/wms/lots', {
        token: t2ManagerToken,
        headers: { Cookie: '' },
        data: {
          organizationId: orgT1,
          catalogVariantId: randomUUID(),
          sku: 'SKU-FOREIGN',
          lotNumber: `LOT-${marker}`,
        },
      })
      expect(foreignLotAttempt.status(), 'T2 must be denied creating a lot in T1 org').toBe(403)
      expect(await readJsonSafe<{ error?: string }>(foreignLotAttempt)).toMatchObject({ error: 'Forbidden' })
      expect(foreignLotAttempt.headers()['x-om-operation']).toBeUndefined()

      // Verify DB state: zero warehouses/lots/completed audit entries for T2, and T1 primary is untouched
      await withClient(async (client) => {
        const t2Warehouses = await client.query<{ count: string }>(
          'select count(*) from wms_warehouses where tenant_id = $1',
          [tenantT2],
        )
        expect(Number(t2Warehouses.rows[0].count), 'T2 should have no created warehouses after denials').toBe(0)

        const t2Lots = await client.query<{ count: string }>(
          'select count(*) from wms_inventory_lots where tenant_id = $1',
          [tenantT2],
        )
        expect(Number(t2Lots.rows[0].count), 'T2 should have no created lots after denial').toBe(0)

        const t2Logs = await client.query<{ count: string }>(
          "select count(*) from action_logs where tenant_id = $1 and command_id in ('wms.warehouses.create', 'wms.lots.create') and execution_state = 'done'",
          [tenantT2],
        )
        expect(Number(t2Logs.rows[0].count), 'denied T2 commands should not record done audit entries').toBe(0)

        const t1PrimaryRow = await client.query<{ is_primary: boolean }>(
          'select is_primary from wms_warehouses where id = $1 and tenant_id = $2 and deleted_at is null',
          [t1PrimaryId, tenantT1],
        )
        expect(t1PrimaryRow.rows, 'T1 primary warehouse row should remain primary in DB').toEqual([{ is_primary: true }])
      })

      // Verify via T1 API that T1's primary warehouse is still primary
      const t1ListResponse = await apiRequest(request, 'GET', `/api/wms/warehouses?ids=${encodeURIComponent(t1PrimaryId)}`, {
        token: t1AdminToken,
        headers: { Cookie: `om_selected_org=${orgT1}` },
      })
      expect(t1ListResponse.status(), 'T1 should read its primary warehouse').toBe(200)
      const t1List = await readJsonSafe<WarehouseListResponse>(t1ListResponse)
      expect(t1List?.items?.find((item) => item.id === t1PrimaryId)?.is_primary).toBe(true)

      // Verify T1 can still create a warehouse with the code T2 attempted to squat
      const t1ContestedCreate = await apiRequest(request, 'POST', '/api/wms/warehouses', {
        token: t1AdminToken,
        headers: { Cookie: `om_selected_org=${orgT1}` },
        data: {
          organizationId: orgT1,
          name: 'T1 Legitimate Warehouse',
          code: contestedCode,
          isPrimary: false,
          isActive: true,
        },
      })
      expect(t1ContestedCreate.status(), 'T1 must still be able to use the warehouse code').toBe(201)

      // Control: T2 can create a primary warehouse in its own organization without affecting T1
      const t2OwnPrimary = await apiRequest(request, 'POST', '/api/wms/warehouses', {
        token: t2ManagerToken,
        headers: { Cookie: `om_selected_org=${orgT2}` },
        data: {
          organizationId: orgT2,
          name: 'T2 Own Primary',
          code: t2PrimaryCode,
          isPrimary: true,
          isActive: true,
        },
      })
      expect(t2OwnPrimary.status(), 'T2 should create a primary warehouse in its own org').toBe(201)

      await withClient(async (client) => {
        const t1PrimaryStillTrue = await client.query<{ is_primary: boolean }>(
          'select is_primary from wms_warehouses where id = $1 and tenant_id = $2 and deleted_at is null',
          [t1PrimaryId, tenantT1],
        )
        expect(t1PrimaryStillTrue.rows, 'T1 primary must remain true after T2 creates its own primary').toEqual([
          { is_primary: true },
        ])
      })
    } finally {
      await withClient(async (client) => {
        for (const table of [
          'wms_inventory_lots',
          'wms_warehouses',
          'action_logs',
          'entity_indexes',
          'search_tokens',
        ]) {
          await client.query(`delete from ${table} where tenant_id = any($1::uuid[])`, [tenantIds])
        }
        for (const table of ['sessions', 'user_acls', 'user_roles']) {
          await client.query(`delete from ${table} where user_id = any($1::uuid[])`, [userIds])
        }
        await client.query('delete from users where id = any($1::uuid[])', [userIds])
        await client.query('delete from organizations where id = any($1::uuid[])', [organizationIds])
        await client.query('delete from tenants where id = any($1::uuid[])', [tenantIds])
      })
    }
  })
})
