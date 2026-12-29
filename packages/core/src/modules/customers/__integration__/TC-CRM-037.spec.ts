import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createCompanyFixture, deleteEntityIfExists, readJsonSafe } from '@open-mercato/core/helpers/integration/crmFixtures'

type JsonRecord = Record<string, unknown>

type TeamMemberResponse = {
  items?: Array<{
    userId?: string
    user_id?: string
  }>
}

type CompanyPeopleResponse = JsonRecord & {
  people?: Array<JsonRecord>
}

type RolesResponse = JsonRecord & {
  items?: Array<JsonRecord>
}

test.describe('TC-CRM-037: Company people and roles payload extensions', () => {
  test('should expose extended people include fields and nullable role phone', async ({ request }) => {
    let token: string | null = null
    let companyId: string | null = null
    let personId: string | null = null
    let createdRoleId: string | null = null
    let createdRoleTypeId: string | null = null

    try {
      token = await getAuthToken(request, 'admin')
      const dictRes = await apiRequest(request, 'GET', '/api/customers/dictionaries/person-company-roles', { token })
      expect(dictRes.ok(), `role types dictionary should load: ${dictRes.status()}`).toBeTruthy()
      const dictBody = (await readJsonSafe<{ items?: Array<{ value?: string }> }>(dictRes)) ?? {}
      if (!(dictBody.items ?? []).some((item) => item.value === 'account_manager')) {
        const createDictRes = await apiRequest(request, 'POST', '/api/customers/dictionaries/person-company-roles', {
          token,
          data: { value: 'account_manager', label: 'Account manager' },
        })
        expect(createDictRes.status(), await createDictRes.text()).toBe(201)
        createdRoleTypeId = ((await readJsonSafe<{ id?: string }>(createDictRes))?.id) ?? null
      }
      companyId = await createCompanyFixture(request, token, `QA Company People ${Date.now()}`)

      const createPersonResponse = await apiRequest(request, 'POST', '/api/customers/people', {
        token,
        data: {
          firstName: 'Ada',
          lastName: 'Lovelace',
          displayName: 'Ada Lovelace',
          primaryEmail: `ada.${Date.now()}@example.com`,
          status: 'active',
          lifecycleStage: 'lead',
          source: 'linkedin',
          companyEntityId: companyId,
        },
      })
      const createdPersonPayload = (await readJsonSafe<JsonRecord>(createPersonResponse)) ?? {}
      expect(createPersonResponse.ok(), `person create should succeed: ${createPersonResponse.status()}`).toBeTruthy()
      personId =
        typeof createdPersonPayload.id === 'string'
          ? createdPersonPayload.id
          : typeof createdPersonPayload.entityId === 'string'
            ? createdPersonPayload.entityId
            : null
      expect(personId).toBeTruthy()

      const companyDetailResponse = await apiRequest(
        request,
        'GET',
        `/api/customers/companies/${encodeURIComponent(companyId)}?include=people`,
        { token },
      )
      const companyDetailPayload = (await readJsonSafe<CompanyPeopleResponse>(companyDetailResponse)) ?? {}
      expect(companyDetailResponse.ok(), `company detail should succeed: ${companyDetailResponse.status()}`).toBeTruthy()
      const people = Array.isArray(companyDetailPayload.people) ? companyDetailPayload.people : []
      const person = people.find((entry) => entry.id === personId)
      expect(person).toBeTruthy()
      expect(person).toMatchObject({
        id: personId,
        source: 'linkedin',
        status: 'active',
        lifecycleStage: 'lead',
      })
      expect(person).toHaveProperty('temperature')
      expect(person).toHaveProperty('linkedAt')
      expect(typeof person?.linkedAt === 'string' && person.linkedAt.length > 0).toBeTruthy()

      // Ephemeral seed may include team members without a bound user account; scan until we find one.
      const teamMembersResponse = await apiRequest(
        request,
        'GET',
        '/api/staff/team-members?pageSize=50&isActive=true',
        { token },
      )
      const teamMembersPayload = await readJsonSafe(teamMembersResponse) as TeamMemberResponse
      expect(teamMembersResponse.ok(), `team members should load: ${teamMembersResponse.status()}`).toBeTruthy()
      const userId = (teamMembersPayload.items ?? []).reduce<string | null>((acc, member) => {
        if (acc) return acc
        if (typeof member.userId === 'string' && member.userId.length > 0) return member.userId
        if (typeof member.user_id === 'string' && member.user_id.length > 0) return member.user_id
        return null
      }, null)
      expect(userId, 'seeded staff should include at least one team member with a user id').toBeTruthy()

      const assignRoleResponse = await apiRequest(
        request,
        'POST',
        `/api/customers/companies/${encodeURIComponent(companyId)}/roles`,
        {
          token,
          data: {
            roleType: 'account_manager',
            userId,
          },
        },
      )
      expect(assignRoleResponse.ok(), `role create should succeed: ${assignRoleResponse.status()}`).toBeTruthy()
      createdRoleId = ((await readJsonSafe<{ id?: string }>(assignRoleResponse))?.id) ?? null

      const rolesResponse = await apiRequest(
        request,
        'GET',
        `/api/customers/companies/${encodeURIComponent(companyId)}/roles`,
        { token },
      )
      const rolesPayload = (await readJsonSafe<RolesResponse>(rolesResponse)) ?? {}
      expect(rolesResponse.ok(), `roles list should succeed: ${rolesResponse.status()}`).toBeTruthy()
      const roles = Array.isArray(rolesPayload.items) ? rolesPayload.items : []
      expect(roles).toHaveLength(1)
      expect(roles[0]).toHaveProperty('userPhone')
      expect(roles[0].userPhone ?? null).toBeNull()
    } finally {
      if (token && companyId && createdRoleId) {
        await apiRequest(request, 'DELETE', `/api/customers/companies/${encodeURIComponent(companyId)}/roles?roleId=${encodeURIComponent(createdRoleId)}`, { token }).catch(() => {})
      }
      if (token && createdRoleTypeId) {
        await apiRequest(request, 'DELETE', `/api/customers/dictionaries/person-company-roles/${encodeURIComponent(createdRoleTypeId)}`, { token }).catch(() => {})
      }
      await deleteEntityIfExists(request, token, '/api/customers/people', personId)
      await deleteEntityIfExists(request, token, '/api/customers/companies', companyId)
    }
  })
})
