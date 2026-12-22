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
  dependsOnModules: ['staff', 'planner'],
}

const TEAM_MEMBERS_PATH = '/api/staff/team-members'
const RULE_SETS_PATH = '/api/planner/availability-rule-sets'
const TENANTS_PATH = '/api/directory/tenants'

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

async function readMemberRecord(
  request: APIRequestContext,
  headers: Record<string, string>,
  memberId: string,
): Promise<{ displayName: string | null; availabilityRuleSetId: string | null }> {
  const response = await request.fetch(
    resolveUrl(`${TEAM_MEMBERS_PATH}?page=1&pageSize=1&ids=${encodeURIComponent(memberId)}`),
    { method: 'GET', headers },
  )
  expect(response.status(), `GET ${TEAM_MEMBERS_PATH} should return 200`).toBe(200)
  const body = await readJsonSafe<{ items?: Array<Record<string, unknown>> }>(response)
  const item = Array.isArray(body?.items) ? body.items[0] : undefined
  expect(item, 'Team member should be returned in list query').toBeTruthy()
  const displayName = typeof item?.displayName === 'string'
    ? item.displayName
    : typeof item?.display_name === 'string'
      ? item.display_name
      : null
  const availabilityRuleSetId = typeof item?.availabilityRuleSetId === 'string'
    ? item.availabilityRuleSetId
    : typeof item?.availability_rule_set_id === 'string'
      ? item.availability_rule_set_id
      : null
  return { displayName, availabilityRuleSetId }
}

test('Staff team-member create and update enforce tenant, organization, and active scope for availabilityRuleSetId', async ({ request }) => {
  const stamp = randomUUID().slice(0, 8)
  const actor = await createMultiOrgAdmin(request, {
    features: ['staff.view', 'staff.manage_team', 'planner.view', 'planner.manage_availability'],
    label: 'staff-ruleset-scope',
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
  let memberId: string | null = null

  await withCredentialIsolatedRequest(async (provisionRequest) => {
    const superadminToken = await getAuthToken(provisionRequest, 'superadmin')
    let foreignHeaders: Record<string, string> | null = null

    try {
      ownRuleSetId = await createRuleSetInScope(request, selectedOrgHeaders, `QA Own Schedule A ${stamp}`)
      secondOwnRuleSetId = await createRuleSetInScope(request, selectedOrgHeaders, `QA Own Schedule B ${stamp}`)
      deletedOwnRuleSetId = await createRuleSetInScope(request, selectedOrgHeaders, `QA Deleted Schedule ${stamp}`)
      const deleteDeletedResp = await request.fetch(
        resolveUrl(`${RULE_SETS_PATH}?id=${encodeURIComponent(deletedOwnRuleSetId)}`),
        { method: 'DELETE', headers: selectedOrgHeaders },
      )
      expect(deleteDeletedResp.status(), 'Deleting test rule set should return 200').toBe(200)

      otherOrgRuleSetId = await createRuleSetInScope(request, homeOrgHeaders, `QA Other Org Schedule ${stamp}`)

      const tenantResp = await apiRequest(provisionRequest, 'POST', TENANTS_PATH, {
        token: superadminToken,
        data: { name: `QA Foreign Tenant ${stamp}` },
      })
      expect(tenantResp.status(), 'POST /api/directory/tenants should return 201').toBe(201)
      foreignTenantId = expectId((await readJsonSafe<{ id?: string }>(tenantResp))?.id, 'Foreign tenant id')
      foreignOrgId = await createOrganizationFixture(provisionRequest, superadminToken, {
        tenantId: foreignTenantId,
        name: `QA Foreign Org ${stamp}`,
      })
      foreignHeaders = scopedHeaders(superadminToken, foreignOrgId, foreignTenantId)
      foreignTenantRuleSetId = await createRuleSetInScope(
        provisionRequest,
        foreignHeaders,
        `QA Foreign Tenant Schedule ${stamp}`,
      )

      const invalidTargets = [
        { label: 'other organization', id: otherOrgRuleSetId },
        { label: 'other tenant', id: foreignTenantRuleSetId },
        { label: 'soft-deleted', id: deletedOwnRuleSetId },
        { label: 'missing', id: randomUUID() },
      ]

      for (const target of invalidTargets) {
        const createBad = await request.fetch(resolveUrl(TEAM_MEMBERS_PATH), {
          method: 'POST',
          headers: selectedOrgHeaders,
          data: {
            displayName: `QA Rejected Member ${target.label} ${stamp}`,
            availabilityRuleSetId: target.id,
          },
        })
        expect(createBad.status(), `POST with ${target.label} rule set must return 400`).toBe(400)
        const errorBody = await readJsonSafe<{ error?: string }>(createBad)
        expect(errorBody?.error, `POST with ${target.label} rule set should return translated error`).toBe('Schedule not found.')
      }

      const createValid = await request.fetch(resolveUrl(TEAM_MEMBERS_PATH), {
        method: 'POST',
        headers: selectedOrgHeaders,
        data: {
          displayName: `QA Scoped Member ${stamp}`,
          availabilityRuleSetId: ownRuleSetId,
        },
      })
      expect(createValid.status(), 'POST with same-org rule set should return 201').toBe(201)
      memberId = expectId((await readJsonSafe<{ id?: string }>(createValid))?.id, 'Created team member id')

      const initialRecord = await readMemberRecord(request, selectedOrgHeaders, memberId)
      expect(initialRecord.availabilityRuleSetId).toBe(ownRuleSetId)

      for (const target of invalidTargets) {
        const updateBad = await request.fetch(resolveUrl(TEAM_MEMBERS_PATH), {
          method: 'PUT',
          headers: selectedOrgHeaders,
          data: {
            id: memberId,
            displayName: `QA Should Not Persist ${target.label}`,
            availabilityRuleSetId: target.id,
          },
        })
        expect(updateBad.status(), `PUT with ${target.label} rule set must return 400`).toBe(400)
        const errorBody = await readJsonSafe<{ error?: string }>(updateBad)
        expect(errorBody?.error, `PUT with ${target.label} rule set should return translated error`).toBe('Schedule not found.')

        const afterRejected = await readMemberRecord(request, selectedOrgHeaders, memberId)
        expect(afterRejected.availabilityRuleSetId).toBe(ownRuleSetId)
        expect(afterRejected.displayName).toBe(`QA Scoped Member ${stamp}`)
      }

      const updateOmitted = await request.fetch(resolveUrl(TEAM_MEMBERS_PATH), {
        method: 'PUT',
        headers: selectedOrgHeaders,
        data: {
          id: memberId,
          displayName: `QA Renamed Member ${stamp}`,
        },
      })
      expect(updateOmitted.status(), 'PUT omitting availabilityRuleSetId should return 200').toBe(200)
      const afterOmitted = await readMemberRecord(request, selectedOrgHeaders, memberId)
      expect(afterOmitted.displayName).toBe(`QA Renamed Member ${stamp}`)
      expect(afterOmitted.availabilityRuleSetId).toBe(ownRuleSetId)

      const updateValid = await request.fetch(resolveUrl(TEAM_MEMBERS_PATH), {
        method: 'PUT',
        headers: selectedOrgHeaders,
        data: {
          id: memberId,
          availabilityRuleSetId: secondOwnRuleSetId,
        },
      })
      expect(updateValid.status(), 'PUT with another same-org rule set should return 200').toBe(200)
      const afterValid = await readMemberRecord(request, selectedOrgHeaders, memberId)
      expect(afterValid.availabilityRuleSetId).toBe(secondOwnRuleSetId)

      const updateCleared = await request.fetch(resolveUrl(TEAM_MEMBERS_PATH), {
        method: 'PUT',
        headers: selectedOrgHeaders,
        data: {
          id: memberId,
          availabilityRuleSetId: null,
        },
      })
      expect(updateCleared.status(), 'PUT clearing availabilityRuleSetId to null should return 200').toBe(200)
      const afterCleared = await readMemberRecord(request, selectedOrgHeaders, memberId)
      expect(afterCleared.availabilityRuleSetId).toBeNull()
    } finally {
      if (memberId) {
        await request.fetch(resolveUrl(`${TEAM_MEMBERS_PATH}?id=${encodeURIComponent(memberId)}`), {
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
