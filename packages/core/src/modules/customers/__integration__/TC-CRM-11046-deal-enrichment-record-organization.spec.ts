import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createOrganizationFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteUserIfExists,
  setUserAclVisibility,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

/**
 * TC-CRM-11046: CRUD response enrichers receive the record organization.
 *
 * Issue: https://github.com/open-mercato/open-mercato/issues/11046
 * Spec: .ai/specs/implemented/SPEC-041d-response-enrichers.md
 *   - Under "All organizations" the deals list must count each deal's open
 *     interactions in that deal's own organization (`_pipeline.openActivitiesCount`).
 *   - With a parent organization selected, a child organization's deal gets its own count.
 *   - A caller restricted to one organization never sees another organization's deal or data.
 */

type DealItem = { id: string; organization_id?: string; _pipeline?: { openActivitiesCount?: number } }
type DealList = { items: DealItem[]; total: number }

const ALL_ORGANIZATIONS = '__all__'

async function createInOrganization(
  request: APIRequestContext,
  token: string,
  organizationId: string,
  path: string,
  data: Record<string, unknown>,
): Promise<string> {
  const response = await apiRequest(request, 'POST', path, {
    token,
    data,
    headers: { Cookie: `om_selected_org=${organizationId}` },
  })
  const body = await readJsonSafe<Record<string, unknown>>(response)
  expect(response.ok(), `POST ${path} in organization ${organizationId} returned ${response.status()}`).toBeTruthy()
  return expectId(body?.id ?? body?.dealId ?? body?.entityId, `${path} create response should include an id`)
}

async function listDeals(
  request: APIRequestContext,
  token: string,
  dealIds: string[],
  selectedOrganization: string,
): Promise<{ body: DealList; raw: string }> {
  const query = new URLSearchParams({ ids: dealIds.join(','), pageSize: '100' })
  const response = await apiRequest(request, 'GET', `/api/customers/deals?${query}`, {
    token,
    headers: { Cookie: `om_selected_org=${selectedOrganization}` },
  })
  const raw = await response.text()
  expect(response.status(), `GET /api/customers/deals with om_selected_org=${selectedOrganization}`).toBe(200)
  return { body: JSON.parse(raw) as DealList, raw }
}

function countFor(list: DealList, dealId: string): number | undefined {
  return list.items.find((item) => item.id === dealId)?._pipeline?.openActivitiesCount
}

test.describe('TC-CRM-11046: deal enrichment uses the record organization', () => {
  test('counts open interactions per deal organization and keeps a restricted caller in scope', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const superadminToken = await getAuthToken(request, 'superadmin')
    const { tenantId } = getTokenContext(adminToken)
    expect(tenantId, 'admin token carries a tenant').toBeTruthy()

    const marker = randomUUID()
    const password = `Aa1!${marker}`
    const unrestrictedEmail = `crm-11046-all-${marker}@example.com`
    const restrictedEmail = `crm-11046-a-${marker}@example.com`
    let parentOrganizationId: string | null = null
    let childOrganizationId: string | null = null
    let unrestrictedUserId: string | null = null
    let restrictedUserId: string | null = null
    let unrestrictedToken: string | null = null
    const companies: string[] = []
    const deals: string[] = []
    const interactions: string[] = []

    try {
      parentOrganizationId = await createOrganizationFixture(request, superadminToken, {
        name: `TC-CRM-11046 B parent ${marker}`,
        tenantId,
      })
      childOrganizationId = await createOrganizationFixture(request, superadminToken, {
        name: `TC-CRM-11046 A child ${marker}`,
        tenantId,
        parentId: parentOrganizationId,
      })

      unrestrictedUserId = await createUserFixture(request, superadminToken, {
        email: unrestrictedEmail, password, organizationId: parentOrganizationId, roles: [],
      })
      await setUserAclVisibility(request, superadminToken, {
        userId: unrestrictedUserId, organizations: null, features: ['customers.*'],
      })
      restrictedUserId = await createUserFixture(request, superadminToken, {
        email: restrictedEmail, password, organizationId: childOrganizationId, roles: [],
      })
      await setUserAclVisibility(request, superadminToken, {
        userId: restrictedUserId, organizations: [childOrganizationId], features: ['customers.*'],
      })
      unrestrictedToken = await getAuthToken(request, unrestrictedEmail, password)
      const restrictedToken = await getAuthToken(request, restrictedEmail, password)

      const seedDeal = async (organizationId: string, label: string, statuses: string[]) => {
        const companyId = await createInOrganization(request, unrestrictedToken!, organizationId, '/api/customers/companies', {
          displayName: `TC-CRM-11046 ${label} company ${marker}`,
        })
        companies.push(companyId)
        const dealId = await createInOrganization(request, unrestrictedToken!, organizationId, '/api/customers/deals', {
          title: `TC-CRM-11046 ${label} deal ${marker}`,
          companyIds: [companyId],
        })
        deals.push(dealId)
        for (const status of statuses) {
          interactions.push(await createInOrganization(request, unrestrictedToken!, organizationId, '/api/customers/interactions', {
            entityId: companyId,
            dealId,
            interactionType: 'task',
            title: `TC-CRM-11046 ${label} ${status} ${marker}`,
            status,
          }))
        }
        return { companyId, dealId }
      }

      const childDeal = await seedDeal(childOrganizationId, 'A', ['planned', 'in_progress', 'done', 'canceled'])
      const parentDeal = await seedDeal(parentOrganizationId, 'B', ['planned', 'planned', 'planned'])
      const dealIds = [childDeal.dealId, parentDeal.dealId]

      const all = await listDeals(request, unrestrictedToken, dealIds, ALL_ORGANIZATIONS)
      expect(all.body.items.map((item) => item.id).sort(), 'unrestricted caller sees both deals').toEqual([...dealIds].sort())
      expect(countFor(all.body, childDeal.dealId), 'A deal counts planned + in_progress only').toBe(2)
      expect(countFor(all.body, parentDeal.dealId), 'B deal counts its three planned interactions').toBe(3)

      const parentSelected = await listDeals(request, unrestrictedToken, dealIds, parentOrganizationId)
      expect(parentSelected.body.items.map((item) => item.id).sort(), 'parent selection includes the child deal').toEqual([...dealIds].sort())
      expect(countFor(parentSelected.body, childDeal.dealId), 'child deal keeps its own count with the parent selected').toBe(2)
      expect(countFor(parentSelected.body, parentDeal.dealId), 'parent deal count with the parent selected').toBe(3)

      const restricted = await listDeals(request, restrictedToken, dealIds, ALL_ORGANIZATIONS)
      expect(restricted.body.items.map((item) => item.id), 'restricted caller sees only the A deal').toEqual([childDeal.dealId])
      expect(restricted.body.total, 'restricted total excludes the B deal').toBe(1)
      expect(countFor(restricted.body, childDeal.dealId), 'restricted caller still gets the A count').toBe(2)
      for (const hidden of [parentDeal.dealId, parentDeal.companyId, parentOrganizationId]) {
        expect(restricted.raw, `restricted response must not mention ${hidden}`).not.toContain(hidden)
      }
      expect(restricted.raw, 'restricted response must not mention B fixtures').not.toContain(`TC-CRM-11046 B `)

      const direct = await listDeals(request, restrictedToken, [parentDeal.dealId], ALL_ORGANIZATIONS)
      expect(direct.body.items, 'restricted caller cannot read the B deal by id').toEqual([])
      expect(direct.body.total).toBe(0)
    } finally {
      const cleanupToken = unrestrictedToken ?? superadminToken
      for (const id of interactions) await deleteEntityIfExists(request, cleanupToken, '/api/customers/interactions', id)
      for (const id of deals) await deleteEntityIfExists(request, cleanupToken, '/api/customers/deals', id)
      for (const id of companies) await deleteEntityIfExists(request, cleanupToken, '/api/customers/companies', id)
      await deleteUserIfExists(request, superadminToken, restrictedUserId)
      await deleteUserIfExists(request, superadminToken, unrestrictedUserId)
      await deleteOrganizationIfExists(request, superadminToken, childOrganizationId)
      await deleteOrganizationIfExists(request, superadminToken, parentOrganizationId)
    }
  })
})
