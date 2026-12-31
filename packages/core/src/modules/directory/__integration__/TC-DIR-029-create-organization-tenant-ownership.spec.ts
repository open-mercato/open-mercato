import { expect, test } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import {
  deleteGeneralEntityIfExists,
  getTokenContext,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'

type CreateRouteCase = {
  name: string
  path: string
  buildPayload: (stamp: string) => Record<string, unknown>
}

const CREATE_ROUTE_CASES: readonly CreateRouteCase[] = [
  { name: 'sales shipping methods', path: '/api/sales/shipping-methods', buildPayload: (s) => ({ name: `Ship ${s}`, code: `ship-${s}` }) },
  { name: 'sales payment methods', path: '/api/sales/payment-methods', buildPayload: (s) => ({ name: `Pay ${s}`, code: `pay-${s}` }) },
  { name: 'sales delivery windows', path: '/api/sales/delivery-windows', buildPayload: (s) => ({ name: `Win ${s}`, code: `win-${s}` }) },
  { name: 'sales tags', path: '/api/sales/tags', buildPayload: (s) => ({ slug: `tag-${s}`, label: `Tag ${s}` }) },
  { name: 'sales tax rates', path: '/api/sales/tax-rates', buildPayload: (s) => ({ name: `Tax ${s}`, code: `tax-${s}`, rate: 23 }) },
  { name: 'sales channels', path: '/api/sales/channels', buildPayload: (s) => ({ name: `Chan ${s}`, code: `chan-${s}` }) },
  { name: 'sales order statuses', path: '/api/sales/order-statuses', buildPayload: (s) => ({ value: `stat-${s}`, label: `Status ${s}` }) },
  { name: 'staff teams', path: '/api/staff/teams', buildPayload: (s) => ({ name: `Team ${s}` }) },
  { name: 'staff team members', path: '/api/staff/team-members', buildPayload: (s) => ({ displayName: `Member ${s}` }) },
  { name: 'staff timesheet tags', path: '/api/staff/timesheets/tags', buildPayload: (s) => ({ slug: `ts-${s}`, label: `TS ${s}` }) },
  { name: 'resources resource types', path: '/api/resources/resource-types', buildPayload: (s) => ({ name: `Type ${s}` }) },
  { name: 'resources resources', path: '/api/resources/resources', buildPayload: (s) => ({ name: `Res ${s}` }) },
  { name: 'planner availability rule sets', path: '/api/planner/availability-rule-sets', buildPayload: (s) => ({ name: `Rules ${s}`, timezone: 'UTC' }) },
  { name: 'catalog option schemas', path: '/api/catalog/option-schemas', buildPayload: (s) => ({ name: `Opt ${s}`, code: `opt-${s}`, schema: { options: [] } }) },
  { name: 'catalog products', path: '/api/catalog/products', buildPayload: (s) => ({ title: `Prod ${s}` }) },
  { name: 'catalog categories', path: '/api/catalog/categories', buildPayload: (s) => ({ name: `Cat ${s}` }) },
]

test.describe('TC-DIR-029: Create routes reject foreign/missing organizationId and audit logs scope org names to tenant (#14963)', () => {
  test('rejects foreign, random, and deleted organizationIds across create routes while allowing sibling orgs and hiding foreign org names in audit logs', async ({ request }) => {
    const superToken = await getAuthToken(request, 'superadmin')
    const { tenantId: tenantOneId, organizationId: tenantOnePrimaryOrgId } = getTokenContext(superToken)
    expect(tenantOneId).toBeTruthy()
    expect(tenantOnePrimaryOrgId).toBeTruthy()

    const stamp = randomUUID().slice(0, 8)
    const foreignOrgName = `QA Secret Foreign Org ${stamp}`
    const randomOrgId = randomUUID()
    const cleanups: Array<() => Promise<unknown>> = []

    try {
      // Create foreign tenant + foreign organization
      const foreignTenantRes = await apiRequest(request, 'POST', '/api/directory/tenants', {
        token: superToken,
        data: { name: `QA Foreign Tenant ${stamp}` },
      })
      expect(foreignTenantRes.status(), 'create foreign tenant').toBe(201)
      const foreignTenantId = ((await readJsonSafe<{ id?: string }>(foreignTenantRes))?.id) ?? ''
      expect(foreignTenantId).toBeTruthy()
      cleanups.push(() => deleteGeneralEntityIfExists(request, superToken, '/api/directory/tenants', foreignTenantId))

      const foreignOrgId = await createOrganizationFixture(request, superToken, {
        tenantId: foreignTenantId,
        name: foreignOrgName,
      })
      cleanups.push(() => deleteOrganizationIfExists(request, superToken, foreignOrgId))

      // Create sibling live org and soft-deleted org in tenant 1
      const siblingOrgId = await createOrganizationFixture(request, superToken, {
        tenantId: tenantOneId!,
        name: `QA Sibling Org ${stamp}`,
      })
      cleanups.push(() => deleteOrganizationIfExists(request, superToken, siblingOrgId))

      const deletedOrgId = await createOrganizationFixture(request, superToken, {
        tenantId: tenantOneId!,
        name: `QA Deleted Org ${stamp}`,
      })
      await deleteOrganizationIfExists(request, superToken, deletedOrgId)

      // Unrestricted admin in tenant 1 (organizations: null)
      const unrestrictedRoleId = await createRoleFixture(request, superToken, {
        tenantId: tenantOneId!,
        name: `qa-14963-unrestricted-${stamp}`,
      })
      cleanups.push(() => deleteRoleIfExists(request, superToken, unrestrictedRoleId))
      await setRoleAclFeatures(request, superToken, {
        roleId: unrestrictedRoleId,
        features: ['*'],
        organizations: null,
      })
      const unrestrictedEmail = `qa-14963-admin-${stamp}@example.test`
      const unrestrictedPassword = `Qa1!${randomUUID()}`
      const unrestrictedUserId = await createUserFixture(request, superToken, {
        email: unrestrictedEmail,
        password: unrestrictedPassword,
        organizationId: tenantOnePrimaryOrgId!,
        roles: [unrestrictedRoleId],
        name: 'QA Unrestricted Admin',
      })
      cleanups.push(() => deleteUserIfExists(request, superToken, unrestrictedUserId))

      // Restricted admin in tenant 1 (limited to primary org only)
      const restrictedRoleId = await createRoleFixture(request, superToken, {
        tenantId: tenantOneId!,
        name: `qa-14963-restricted-${stamp}`,
      })
      cleanups.push(() => deleteRoleIfExists(request, superToken, restrictedRoleId))
      await setRoleAclFeatures(request, superToken, {
        roleId: restrictedRoleId,
        features: ['*'],
        organizations: [tenantOnePrimaryOrgId!],
      })
      const restrictedEmail = `qa-14963-restricted-${stamp}@example.test`
      const restrictedPassword = `Qa1!${randomUUID()}`
      const restrictedUserId = await createUserFixture(request, superToken, {
        email: restrictedEmail,
        password: restrictedPassword,
        organizationId: tenantOnePrimaryOrgId!,
        roles: [restrictedRoleId],
        name: 'QA Restricted Admin',
      })
      cleanups.push(() => deleteUserIfExists(request, superToken, restrictedUserId))

      const unrestrictedToken = await getAuthToken(request, unrestrictedEmail, unrestrictedPassword)
      const restrictedToken = await getAuthToken(request, restrictedEmail, restrictedPassword)

      await withCredentialIsolatedRequest(async (iso) => {
        // 1. Table test over all 16 affected create routes: foreign, random, and deleted orgs must all answer 403
        for (const routeCase of CREATE_ROUTE_CASES) {
          for (const [kind, targetOrgId] of [
            ['foreign', foreignOrgId],
            ['random', randomOrgId],
            ['deleted', deletedOrgId],
          ] as const) {
            const res = await apiRequest(iso, 'POST', routeCase.path, {
              token: unrestrictedToken,
              data: {
                ...routeCase.buildPayload(`${stamp}-${kind}`),
                organizationId: targetOrgId,
              },
            })
            expect(
              res.status(),
              `${routeCase.name} (${routeCase.path}) with ${kind} organizationId must return 403`,
            ).toBe(403)
          }
        }

        // 2. All-organizations view with foreign organizationId must also answer 403
        for (const routeCase of [CREATE_ROUTE_CASES[0], CREATE_ROUTE_CASES[7], CREATE_ROUTE_CASES[14]]) {
          const allOrgsRes = await apiRequest(iso, 'POST', routeCase.path, {
            token: unrestrictedToken,
            headers: { cookie: 'om_selected_org=__all__' },
            data: {
              ...routeCase.buildPayload(`${stamp}-all`),
              organizationId: foreignOrgId,
            },
          })
          expect(
            allOrgsRes.status(),
            `${routeCase.name} under All organizations with foreign organizationId must return 403`,
          ).toBe(403)
        }

        // 3. Control: unrestricted admin CAN create in a live sibling organization of the same tenant
        const siblingShipRes = await apiRequest(iso, 'POST', '/api/sales/shipping-methods', {
          token: unrestrictedToken,
          data: {
            name: `Sibling Ship ${stamp}`,
            code: `sib-ship-${stamp}`,
            organizationId: siblingOrgId,
          },
        })
        expect(siblingShipRes.status(), 'sibling org shipping-method create should return 201').toBe(201)
        const siblingShipBody = await readJsonSafe<{ id?: string }>(siblingShipRes)
        expect(siblingShipBody?.id, 'sibling shipping method id').toBeTruthy()
        if (siblingShipBody?.id) {
          cleanups.push(() =>
            apiRequest(request, 'DELETE', `/api/sales/shipping-methods?id=${encodeURIComponent(siblingShipBody.id!)}`, {
              token: superToken,
              headers: { cookie: `om_selected_org=${siblingOrgId}` },
            }).catch(() => undefined),
          )
          const siblingShipRead = await apiRequest(
            iso,
            'GET',
            `/api/sales/shipping-methods?id=${encodeURIComponent(siblingShipBody.id)}`,
            {
              token: unrestrictedToken,
              headers: { cookie: `om_selected_org=${siblingOrgId}` },
            },
          )
          expect(siblingShipRead.status()).toBe(200)
          const siblingShipList = await readJsonSafe<{ items?: Array<{ id: string; organizationId: string | null }> }>(siblingShipRead)
          expect(siblingShipList?.items?.[0]?.organizationId).toBe(siblingOrgId)
        }

        const siblingCatRes = await apiRequest(iso, 'POST', '/api/catalog/categories', {
          token: unrestrictedToken,
          data: {
            name: `Sibling Cat ${stamp}`,
            organizationId: siblingOrgId,
          },
        })
        expect(siblingCatRes.status(), 'sibling org catalog category create should return 201').toBe(201)
        const siblingCatBody = await readJsonSafe<{ id?: string }>(siblingCatRes)
        expect(siblingCatBody?.id, 'sibling catalog category id').toBeTruthy()
        if (siblingCatBody?.id) {
          cleanups.push(() =>
            apiRequest(request, 'DELETE', `/api/catalog/categories?id=${encodeURIComponent(siblingCatBody.id!)}`, {
              token: superToken,
              headers: { cookie: `om_selected_org=${siblingOrgId}` },
            }).catch(() => undefined),
          )
          const siblingCatRead = await apiRequest(
            iso,
            'GET',
            `/api/catalog/categories?ids=${encodeURIComponent(siblingCatBody.id)}`,
            {
              token: unrestrictedToken,
              headers: { cookie: `om_selected_org=${siblingOrgId}` },
            },
          )
          expect(siblingCatRead.status()).toBe(200)
          const siblingCatList = await readJsonSafe<{ items?: Array<{ id: string; organization_id?: string | null; organizationId?: string | null }> }>(siblingCatRead)
          const persistedCatOrg = siblingCatList?.items?.[0]?.organizationId ?? siblingCatList?.items?.[0]?.organization_id
          expect(persistedCatOrg).toBe(siblingOrgId)
        }

        // 3b. Superadmin branch: mismatched tenant+org rejected (including switching tenantId while omitting organizationId), matched pair allowed
        const superMismatchOrgRes = await apiRequest(iso, 'POST', '/api/sales/shipping-methods', {
          token: superToken,
          data: {
            name: `Super Mismatch Org ${stamp}`,
            code: `sup-mis-org-${stamp}`,
            organizationId: foreignOrgId,
          },
        })
        expect(superMismatchOrgRes.status(), 'superadmin targeting foreign org under tenant 1 must return 403').toBe(403)

        const superMismatchTenantRes = await apiRequest(iso, 'POST', '/api/sales/shipping-methods', {
          token: superToken,
          headers: { cookie: `om_selected_org=${tenantOnePrimaryOrgId}` },
          data: {
            name: `Super Mismatch Tenant ${stamp}`,
            code: `sup-mis-ten-${stamp}`,
            tenantId: foreignTenantId,
          },
        })
        expect(superMismatchTenantRes.status(), 'superadmin switching tenantId with tenant 1 selected org must return 403').toBe(403)

        const superMatchedForeignRes = await apiRequest(iso, 'POST', '/api/sales/shipping-methods', {
          token: superToken,
          headers: { cookie: `om_selected_tenant=${foreignTenantId}` },
          data: {
            name: `Super Matched Foreign ${stamp}`,
            code: `sup-ok-${stamp}`,
            organizationId: foreignOrgId,
          },
        })
        expect(superMatchedForeignRes.status(), 'superadmin switched to foreign tenant with matching organizationId should return 201').toBe(201)
        const superMatchedBody = await readJsonSafe<{ id?: string }>(superMatchedForeignRes)
        if (superMatchedBody?.id) {
          cleanups.push(() =>
            apiRequest(request, 'DELETE', `/api/sales/shipping-methods?id=${encodeURIComponent(superMatchedBody.id!)}`, {
              token: superToken,
              headers: { cookie: `om_selected_tenant=${foreignTenantId}; om_selected_org=${foreignOrgId}` },
            }).catch(() => undefined),
          )
        }

        // 4. Control: customers/companies still answers 403 for foreign org
        const customerCompanyRes = await apiRequest(iso, 'POST', '/api/customers/companies', {
          token: unrestrictedToken,
          data: {
            displayName: `Foreign Co ${stamp}`,
            organizationId: foreignOrgId,
          },
        })
        expect(customerCompanyRes.status(), 'customers/companies with foreign org must return 403').toBe(403)

        // 5. Control: restricted admin limited to primary org gets 403 for both sibling and foreign orgs
        const restrictedSiblingRes = await apiRequest(iso, 'POST', '/api/sales/shipping-methods', {
          token: restrictedToken,
          data: {
            name: `Restricted Sib ${stamp}`,
            code: `res-sib-${stamp}`,
            organizationId: siblingOrgId,
          },
        })
        expect(restrictedSiblingRes.status(), 'restricted admin targeting sibling org must return 403').toBe(403)

        const restrictedForeignRes = await apiRequest(iso, 'POST', '/api/sales/shipping-methods', {
          token: restrictedToken,
          data: {
            name: `Restricted For ${stamp}`,
            code: `res-for-${stamp}`,
            organizationId: foreignOrgId,
          },
        })
        expect(restrictedForeignRes.status(), 'restricted admin targeting foreign org must return 403').toBe(403)

        // 6. Audit log display: a tenant-1 entry carrying a foreign tenant-2 organizationId must NOT resolve the foreign org name
        const syntheticResourceId = randomUUID()
        const actionLogId = randomUUID()
        const accessLogId = randomUUID()
        await withClient(async (client) => {
          await client.query(
            `insert into action_logs
               (id, tenant_id, organization_id, actor_user_id, command_id, action_label, resource_kind, resource_id, execution_state, created_at, updated_at)
             values ($1, $2, $3, $4, 'sales.shipping-methods.create', 'Synthetic foreign org entry', 'sales.shipping-method', $5, 'done', now(), now())`,
            [actionLogId, tenantOneId, foreignOrgId, unrestrictedUserId, syntheticResourceId],
          )
          await client.query(
            `insert into access_logs
               (id, tenant_id, organization_id, actor_user_id, resource_kind, resource_id, access_type, fields_json, created_at)
             values ($1, $2, $3, $4, 'sales.shipping-method', $5, 'read', '[]'::jsonb, now())`,
            [accessLogId, tenantOneId, foreignOrgId, unrestrictedUserId, syntheticResourceId],
          )
        })
        cleanups.push(() =>
          withClient(async (client) => {
            await client.query('delete from action_logs where id = $1', [actionLogId])
            await client.query('delete from access_logs where id = $1', [accessLogId])
          }),
        )

        const actionLogsRes = await apiRequest(
          iso,
          'GET',
          `/api/audit_logs/audit-logs/actions?resourceId=${encodeURIComponent(syntheticResourceId)}&organizationId=${encodeURIComponent(foreignOrgId)}`,
          {
            token: unrestrictedToken,
          },
        )
        expect(actionLogsRes.status(), 'GET audit action logs should return 200').toBe(200)
        const actionLogsBody = await readJsonSafe<{
          items?: Array<{ id: string; organizationId: string | null; organizationName: string | null }>
        }>(actionLogsRes)
        const matchedAction = actionLogsBody?.items?.find((item) => item.id === actionLogId)
        expect(matchedAction, 'synthetic action log entry should be returned').toBeTruthy()
        expect(matchedAction?.organizationId).toBe(foreignOrgId)
        expect(matchedAction?.organizationName).toBeNull()
        expect(JSON.stringify(actionLogsBody)).not.toContain(foreignOrgName)

        const accessLogsRes = await apiRequest(
          iso,
          'GET',
          `/api/audit_logs/audit-logs/access?resourceId=${encodeURIComponent(syntheticResourceId)}&organizationId=${encodeURIComponent(foreignOrgId)}`,
          {
            token: unrestrictedToken,
          },
        )
        expect(accessLogsRes.status(), 'GET audit access logs should return 200').toBe(200)
        const accessLogsBody = await readJsonSafe<{
          items?: Array<{ id: string; organizationId: string | null; organizationName: string | null }>
        }>(accessLogsRes)
        const matchedAccess = accessLogsBody?.items?.find((item) => item.id === accessLogId)
        expect(matchedAccess, 'synthetic access log entry should be returned').toBeTruthy()
        expect(matchedAccess?.organizationId).toBe(foreignOrgId)
        expect(matchedAccess?.organizationName).toBeNull()
        expect(JSON.stringify(accessLogsBody)).not.toContain(foreignOrgName)
      })
    } finally {
      for (const cleanup of cleanups.reverse()) {
        await cleanup().catch(() => undefined)
      }
    }
  })
})
