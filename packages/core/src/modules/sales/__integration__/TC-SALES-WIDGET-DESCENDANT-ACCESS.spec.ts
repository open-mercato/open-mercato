import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  apiRequestWithSelectedOrg,
  createOrganizationFixture,
  deleteOrganizationIfExists,
  setUserAclVisibility,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { deleteUserAclInDb, withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createMinimalRoleUser } from '@open-mercato/core/helpers/integration/scopedActorFixtures'

export const integrationMeta = { dependsOnModules: ['dashboards', 'sales'] }

type WidgetItem = { id: string; orderNumber?: string; quoteNumber?: string; grossAmount: string }
type WidgetResult = { items: WidgetItem[]; total: number }

for (const kind of ['orders', 'quotes'] as const) {
  test(`TC-SALES-WIDGET-DESCENDANT-ACCESS: new ${kind} includes descendants but excludes siblings after narrowing a parent grant`, async ({ request, playwright }, testInfo) => {
    expect(process.env.DATABASE_URL, 'Hierarchy assertions require the native runner database').toBeTruthy()
    const superadminToken = await getAuthToken(request, 'superadmin')
    const features = ['dashboards.view', `sales.widgets.new-${kind}`, `sales.${kind}.view`]
    const actor = await createMinimalRoleUser(request, { label: `widget-descendant-${kind}`, features })
    let parentId: string | null = null
    let siblingId: string | null = null
    let childId: string | null = null
    const documents: Array<{ id: string; organizationId: string }> = []
    const anonymous = await playwright.request.newContext({ baseURL: process.env.BASE_URL })

    try {
      parentId = await createOrganizationFixture(request, superadminToken, {
        tenantId: actor.tenantId, name: `Widget parent ${randomUUID()}`,
      })
      childId = await createOrganizationFixture(request, superadminToken, {
        tenantId: actor.tenantId, parentId, name: `Widget child ${randomUUID()}`,
      })
      siblingId = await createOrganizationFixture(request, superadminToken, {
        tenantId: actor.tenantId, name: `Widget sibling ${randomUUID()}`,
      })
      expect(parentId).not.toBe(actor.homeOrgId)
      const hierarchy = await withClient((client) => client.query<{
        id: string; parent_id: string | null; ancestor_ids: string[]; descendant_ids: string[];
      }>('select id, parent_id, ancestor_ids, descendant_ids from organizations where tenant_id = $1 and id = any($2::uuid[]) and deleted_at is null', [actor.tenantId, [parentId, childId]]))
      expect(hierarchy.rows.find((row) => row.id === parentId)?.descendant_ids).toContain(childId)
      expect(hierarchy.rows.find((row) => row.id === childId)).toMatchObject({ parent_id: parentId, ancestor_ids: [parentId] })

      for (const [organizationId, amount] of [[parentId, 17], [childId, 29], [siblingId, 43]] as const) {
        const created = await apiRequestWithSelectedOrg(request, 'POST', `/api/sales/${kind}`, {
          token: superadminToken, selectedOrgId: organizationId,
          data: {
            [kind === 'orders' ? 'orderNumber' : 'quoteNumber']: `QA-${randomUUID()}`,
            currencyCode: 'USD',
            lines: [{ currencyCode: 'USD', quantity: 1, name: `Scope ${randomUUID()}`, unitPriceNet: amount, unitPriceGross: amount }],
          },
        })
        expect(created.ok(), `Create ${kind}: ${created.status()}`).toBe(true)
        const body = await readJsonSafe<{ id: string }>(created)
        documents.push({ id: expectId(body?.id, 'Created sales document'), organizationId })
      }

      const path = `/api/sales/dashboard/widgets/new-${kind}`
      const selectedOptions = { token: actor.token, selectedOrgId: parentId }
      const allOptions = { token: actor.token, selectedOrgId: '__all__' }
      const parentPath = `${path}?organizationId=${parentId}&limit=20`
      await setUserAclVisibility(request, superadminToken, { userId: actor.userId, organizations: [parentId, siblingId], features })
      const broad = await apiRequestWithSelectedOrg(request, 'GET', `${path}?limit=20`, allOptions)
      expect(broad.status()).toBe(200)
      const broadBody = await readJsonSafe<WidgetResult>(broad)
      expect(broadBody?.total).toBe(3)
      expect(broadBody?.items.map((item) => item.id).sort()).toEqual(documents.map((document) => document.id).sort())
      const siblingDocument = broadBody?.items.find((item) => item.id === documents[2].id)
      expect(siblingDocument?.grossAmount).toBe('43')
      const siblingNumber = siblingDocument?.orderNumber ?? siblingDocument?.quoteNumber
      expect(siblingNumber).toBeTruthy()
      const broadParent = await apiRequestWithSelectedOrg(request, 'GET', parentPath, selectedOptions)
      expect(broadParent.status()).toBe(200)
      const broadParentBody = await readJsonSafe<WidgetResult>(broadParent)
      expect(broadParentBody?.total).toBe(1)
      expect(broadParentBody?.items.map((item) => item.id)).toEqual([documents[0].id])

      await setUserAclVisibility(request, superadminToken, { userId: actor.userId, organizations: [parentId], features })
      const directAcl = await withClient((client) => client.query<{ organizations_json: string[]; is_super_admin: boolean }>(
        'select organizations_json, is_super_admin from user_acls where tenant_id = $1 and user_id = $2 and deleted_at is null',
        [actor.tenantId, actor.userId],
      ))
      expect(directAcl.rows).toEqual([{ organizations_json: [parentId], is_super_admin: false }])
      const capabilities: Array<{ organizationId: string; ok: boolean }> = []
      for (const organizationId of [parentId, childId]) {
        const check = await apiRequestWithSelectedOrg(request, 'POST', '/api/auth/feature-check', {
          token: actor.token, selectedOrgId: organizationId, data: { features },
        })
        expect(check.status()).toBe(200)
        const body = await readJsonSafe<{ ok: boolean }>(check)
        expect(body?.ok).toBe(true)
        capabilities.push({ organizationId, ok: body?.ok === true })
      }

      const narrowed = await apiRequestWithSelectedOrg(request, 'GET', `${path}?limit=20`, allOptions)
      expect(narrowed.status()).toBe(200)
      const narrowedBody = await readJsonSafe<WidgetResult>(narrowed)
      expect(narrowedBody?.total).toBe(2)
      expect(narrowedBody?.items).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: documents[0].id, grossAmount: '17' }),
        expect.objectContaining({ id: documents[1].id, grossAmount: '29' }),
      ]))
      const serialized = JSON.stringify(narrowedBody)
      expect(serialized).not.toContain(documents[2].id)
      expect(serialized).not.toContain(siblingNumber)
      expect(serialized).not.toContain('"grossAmount":"43"')

      const sibling = await apiRequestWithSelectedOrg(request, 'GET', `${path}?organizationId=${siblingId}`, selectedOptions)
      expect(sibling.status()).toBe(403)
      const selectedParent = await apiRequestWithSelectedOrg(request, 'GET', parentPath, selectedOptions)
      expect(selectedParent.status()).toBe(200)
      const selectedParentBody = await readJsonSafe<WidgetResult>(selectedParent)
      expect(selectedParentBody?.total).toBe(1)
      expect(selectedParentBody?.items).toEqual(broadParentBody?.items)
      const foreignTenant = await apiRequestWithSelectedOrg(request, 'GET', `${parentPath}&tenantId=${randomUUID()}`, selectedOptions)
      expect(foreignTenant.status()).toBe(403)
      const unauthenticated = await anonymous.get(parentPath)
      expect(unauthenticated.status()).toBe(401)

      await testInfo.attach('persisted-direct-acl-boundary', {
        contentType: 'application/json',
        body: JSON.stringify({ kind, hierarchy: hierarchy.rows, directAcl: directAcl.rows, capabilities, broadAllOrganizations: broadBody, broadSelectedParent: broadParentBody, narrowedAllOrganizations: narrowedBody, narrowedSelectedParent: selectedParentBody, siblingStatus: sibling.status(), tenantForgeryStatus: foreignTenant.status(), anonymousStatus: unauthenticated.status() }, null, 2),
      })
    } finally {
      for (const document of documents.reverse()) {
        const removed = await apiRequestWithSelectedOrg(request, 'DELETE', `/api/sales/${kind}?id=${document.id}`, {
          token: superadminToken, selectedOrgId: document.organizationId,
        })
        expect([200, 404]).toContain(removed.status())
      }
      await deleteUserAclInDb(actor.userId)
      await actor.cleanup()
      await deleteOrganizationIfExists(request, superadminToken, siblingId)
      await deleteOrganizationIfExists(request, superadminToken, childId)
      await deleteOrganizationIfExists(request, superadminToken, parentId)
      await anonymous.dispose()
    }
  })
}
