import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import {
  createOrganizationFixture,
  deleteOrganizationIfExists,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createMultiOrgAdmin } from '@open-mercato/core/helpers/integration/scopedActorFixtures'

export const integrationMeta = {
  dependsOnModules: ['resources', 'planner'],
}

const RESOURCES_PATH = '/api/resources/resources'
const RULE_SETS_PATH = '/api/planner/availability-rule-sets'
const TENANTS_PATH = '/api/directory/tenants'
const UNAVAILABLE_ERROR = 'The selected availability schedule is not available.'
const UNAVAILABLE_CODE = 'resources.resources.errors.availabilityRuleSetUnavailable'

function resolveUrl(path: string): string {
  const baseUrl = process.env.BASE_URL?.trim()
  return baseUrl ? `${baseUrl}${path}` : path
}

function scopedHeaders(token: string, organizationId: string, tenantId?: string): Record<string, string> {
  const cookies = [
    ...(tenantId ? [`om_selected_tenant=${tenantId}`] : []),
    `om_selected_org=${organizationId}`,
  ]
  return {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
    Cookie: cookies.join('; '),
  }
}

async function createRuleSetInScope(
  request: APIRequestContext,
  headers: Record<string, string>,
  name: string,
): Promise<string> {
  const response = await request.fetch(resolveUrl(RULE_SETS_PATH), {
    method: 'POST',
    headers,
    data: { name, timezone: 'UTC' },
  })
  expect(response.status(), `POST ${RULE_SETS_PATH} (${name}) should return 201`).toBe(201)
  const body = await readJsonSafe<{ id?: string }>(response)
  return expectId(body?.id, `Rule set response (${name}) should include id`)
}

async function deleteRuleSetInScope(
  request: APIRequestContext,
  headers: Record<string, string>,
  id: string | null,
): Promise<void> {
  if (!id) return
  await request.fetch(resolveUrl(`${RULE_SETS_PATH}?id=${encodeURIComponent(id)}`), {
    method: 'DELETE',
    headers,
  }).catch(() => undefined)
}

async function readResourceRecord(
  request: APIRequestContext,
  headers: Record<string, string>,
  resourceId: string,
): Promise<{ name: string | null; availabilityRuleSetId: string | null }> {
  const response = await request.fetch(
    resolveUrl(`${RESOURCES_PATH}?page=1&pageSize=1&ids=${encodeURIComponent(resourceId)}`),
    { method: 'GET', headers },
  )
  expect(response.status(), `GET ${RESOURCES_PATH} should return 200`).toBe(200)
  const body = await readJsonSafe<{ items?: Array<Record<string, unknown>> }>(response)
  const item = Array.isArray(body?.items) ? body.items[0] : undefined
  expect(item, 'Resource should be returned in list query').toBeTruthy()
  const name = typeof item?.name === 'string' ? item.name : null
  const availabilityRuleSetId = typeof item?.availabilityRuleSetId === 'string'
    ? item.availabilityRuleSetId
    : typeof item?.availability_rule_set_id === 'string'
      ? item.availability_rule_set_id
      : null
  return { name, availabilityRuleSetId }
}

test('Resource create and update enforce tenant, organization, and active scope for availabilityRuleSetId', async ({ request }) => {
  const stamp = randomUUID().slice(0, 8)
  const actor = await createMultiOrgAdmin(request, {
    features: ['resources.view', 'resources.manage_resources', 'planner.view', 'planner.manage_availability'],
    label: 'resources-ruleset-scope',
  })

  expect(actor.otherOrgId, 'Multi-org actor should have a sibling organization').toBeTruthy()
  const selectedOrgHeaders = {
    Authorization: `Bearer ${actor.token}`,
    'Content-Type': 'application/json',
    ...actor.selectedOrgHeaders,
  }
  const homeOrgHeaders = scopedHeaders(actor.token, actor.homeOrgId)

  let ownRuleSetId: string | null = null
  let secondOwnRuleSetId: string | null = null
  let deletedOwnRuleSetId: string | null = null
  let otherOrgRuleSetId: string | null = null
  let foreignTenantId: string | null = null
  let foreignOrgId: string | null = null
  let foreignTenantRuleSetId: string | null = null
  let resourceId: string | null = null

  await withCredentialIsolatedRequest(async (provisionRequest) => {
    const superadminToken = await getAuthToken(provisionRequest, 'superadmin')
    let foreignHeaders: Record<string, string> | null = null

    try {
      ownRuleSetId = await createRuleSetInScope(request, selectedOrgHeaders, `QA Resource Schedule A ${stamp}`)
      secondOwnRuleSetId = await createRuleSetInScope(request, selectedOrgHeaders, `QA Resource Schedule B ${stamp}`)
      deletedOwnRuleSetId = await createRuleSetInScope(request, selectedOrgHeaders, `QA Resource Deleted Schedule ${stamp}`)
      const deleteDeletedResp = await request.fetch(
        resolveUrl(`${RULE_SETS_PATH}?id=${encodeURIComponent(deletedOwnRuleSetId)}`),
        { method: 'DELETE', headers: selectedOrgHeaders },
      )
      expect(deleteDeletedResp.status(), 'Deleting test rule set should return 200').toBe(200)

      otherOrgRuleSetId = await createRuleSetInScope(request, homeOrgHeaders, `QA Resource Other Org Schedule ${stamp}`)

      const tenantResp = await apiRequest(provisionRequest, 'POST', TENANTS_PATH, {
        token: superadminToken,
        data: { name: `QA Resource Foreign Tenant ${stamp}` },
      })
      expect(tenantResp.status(), 'POST /api/directory/tenants should return 201').toBe(201)
      foreignTenantId = expectId((await readJsonSafe<{ id?: string }>(tenantResp))?.id, 'Foreign tenant id')
      foreignOrgId = await createOrganizationFixture(provisionRequest, superadminToken, {
        tenantId: foreignTenantId,
        name: `QA Resource Foreign Org ${stamp}`,
      })
      foreignHeaders = scopedHeaders(superadminToken, foreignOrgId, foreignTenantId)
      foreignTenantRuleSetId = await createRuleSetInScope(
        provisionRequest,
        foreignHeaders,
        `QA Resource Foreign Tenant Schedule ${stamp}`,
      )

      const invalidTargets = [
        { label: 'other organization', id: otherOrgRuleSetId },
        { label: 'other tenant', id: foreignTenantRuleSetId },
        { label: 'soft-deleted', id: deletedOwnRuleSetId },
        { label: 'missing', id: randomUUID() },
      ]

      for (const target of invalidTargets) {
        const createBad = await request.fetch(resolveUrl(RESOURCES_PATH), {
          method: 'POST',
          headers: selectedOrgHeaders,
          data: {
            name: `QA Rejected Resource ${target.label} ${stamp}`,
            availabilityRuleSetId: target.id,
          },
        })
        expect(createBad.status(), `POST with ${target.label} rule set must return 400`).toBe(400)
        expect(await readJsonSafe(createBad)).toMatchObject({ error: UNAVAILABLE_ERROR, code: UNAVAILABLE_CODE })
      }

      const createValid = await request.fetch(resolveUrl(RESOURCES_PATH), {
        method: 'POST',
        headers: selectedOrgHeaders,
        data: {
          name: `QA Scoped Resource ${stamp}`,
          availabilityRuleSetId: ownRuleSetId,
        },
      })
      expect(createValid.status(), 'POST with same-org rule set should return 201').toBe(201)
      resourceId = expectId((await readJsonSafe<{ id?: string }>(createValid))?.id, 'Created resource id')

      const initialRecord = await readResourceRecord(request, selectedOrgHeaders, resourceId)
      expect(initialRecord.availabilityRuleSetId).toBe(ownRuleSetId)

      for (const target of invalidTargets) {
        const updateBad = await request.fetch(resolveUrl(RESOURCES_PATH), {
          method: 'PUT',
          headers: selectedOrgHeaders,
          data: {
            id: resourceId,
            name: `QA Should Not Persist ${target.label}`,
            availabilityRuleSetId: target.id,
          },
        })
        expect(updateBad.status(), `PUT with ${target.label} rule set must return 400`).toBe(400)
        expect(await readJsonSafe(updateBad)).toMatchObject({ error: UNAVAILABLE_ERROR, code: UNAVAILABLE_CODE })

        const afterRejected = await readResourceRecord(request, selectedOrgHeaders, resourceId)
        expect(afterRejected.availabilityRuleSetId).toBe(ownRuleSetId)
        expect(afterRejected.name).toBe(`QA Scoped Resource ${stamp}`)
      }

      const updateValid = await request.fetch(resolveUrl(RESOURCES_PATH), {
        method: 'PUT',
        headers: selectedOrgHeaders,
        data: {
          id: resourceId,
          availabilityRuleSetId: secondOwnRuleSetId,
        },
      })
      expect(updateValid.status(), 'PUT with another same-org rule set should return 200').toBe(200)
      const afterValid = await readResourceRecord(request, selectedOrgHeaders, resourceId)
      expect(afterValid.availabilityRuleSetId).toBe(secondOwnRuleSetId)

      const updateCleared = await request.fetch(resolveUrl(RESOURCES_PATH), {
        method: 'PUT',
        headers: selectedOrgHeaders,
        data: {
          id: resourceId,
          availabilityRuleSetId: null,
        },
      })
      expect(updateCleared.status(), 'PUT clearing availabilityRuleSetId to null should return 200').toBe(200)
      const afterCleared = await readResourceRecord(request, selectedOrgHeaders, resourceId)
      expect(afterCleared.availabilityRuleSetId).toBeNull()
    } finally {
      if (resourceId) {
        await request.fetch(resolveUrl(`${RESOURCES_PATH}?id=${encodeURIComponent(resourceId)}`), {
          method: 'DELETE',
          headers: selectedOrgHeaders,
        }).catch(() => undefined)
      }
      await deleteRuleSetInScope(request, selectedOrgHeaders, ownRuleSetId)
      await deleteRuleSetInScope(request, selectedOrgHeaders, secondOwnRuleSetId)
      await deleteRuleSetInScope(request, homeOrgHeaders, otherOrgRuleSetId)
      if (foreignHeaders) {
        await deleteRuleSetInScope(provisionRequest, foreignHeaders, foreignTenantRuleSetId)
      }
      await deleteOrganizationIfExists(provisionRequest, superadminToken, foreignOrgId)
      if (foreignTenantId) {
        await apiRequest(provisionRequest, 'DELETE', TENANTS_PATH, {
          token: superadminToken,
          data: { id: foreignTenantId },
        }).catch(() => undefined)
      }
      await actor.cleanup()
    }
  })
})
