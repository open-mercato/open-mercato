import { randomBytes, randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = {
  dependsOnModules: ['auth', 'directory', 'customers'],
}

type ActivityItem = {
  id?: string
  subject?: string | null
  activityType?: string | null
  entityId?: string | null
}

async function listActivitiesForEntity(
  request: APIRequestContext,
  token: string,
  entityId: string,
  headers?: Record<string, string>,
): Promise<ActivityItem[]> {
  const res = await apiRequest(
    request,
    'GET',
    `/api/customers/activities?entityId=${encodeURIComponent(entityId)}&page=1&pageSize=100`,
    { token, ...(headers ? { headers } : {}) },
  )
  expect(res.status(), `GET /api/customers/activities for entity ${entityId} should return 200`).toBe(200)
  const body = await readJsonSafe<{ items?: ActivityItem[] }>(res)
  return body?.items ?? []
}

test('TC-CRM-14890: customers legacy activities route enforces authorized organization scope', async ({ request }) => {
  const superadminToken = await getAuthToken(request, 'superadmin')
  const { tenantId } = getTokenContext(superadminToken)
  expectId(tenantId, 'superadmin token should carry a tenant')

  const suffix = randomUUID().slice(0, 8)
  const organizations: string[] = []
  const roles: string[] = []
  const users: string[] = []
  const people: Array<{ id: string; organizationId: string }> = []
  const createdActivities: Array<{ id: string; organizationId: string }> = []

  const selectOrg = (organizationId: string) => ({
    Cookie: `om_selected_tenant=${encodeURIComponent(tenantId)}; om_selected_org=${encodeURIComponent(organizationId)}`,
  })
  const selectAllOrgs = {
    Cookie: `om_selected_tenant=${encodeURIComponent(tenantId)}; om_selected_org=__all__`,
  }

  const createActor = async (
    label: string,
    homeOrgId: string,
    roleSpecs: Array<{ features: string[]; organizations: string[] | null }>,
  ) => {
    const roleIds: string[] = []
    for (let idx = 0; idx < roleSpecs.length; idx++) {
      const roleId = await createRoleFixture(request, superadminToken, {
        name: `crm-14890-${label}-${idx}-${suffix}`,
        tenantId,
      })
      roles.push(roleId)
      await setRoleAclFeatures(request, superadminToken, {
        roleId,
        features: roleSpecs[idx].features,
        organizations: roleSpecs[idx].organizations,
      })
      roleIds.push(roleId)
    }
    const email = `crm-14890-${label}-${suffix}@example.com`
    const password = `Fixture-${randomBytes(16).toString('hex')}-Aa1!`
    const userId = await createUserFixture(request, superadminToken, {
      email,
      password,
      organizationId: homeOrgId,
      roles: roleIds,
    })
    users.push(userId)
    return withCredentialIsolatedRequest((isolated) => getAuthToken(isolated, email, password))
  }

  const createPersonInOrg = async (organizationId: string, firstName: string) => {
    const res = await apiRequest(request, 'POST', '/api/customers/people', {
      token: superadminToken,
      headers: selectOrg(organizationId),
      data: {
        firstName,
        lastName: `Scope-${suffix}`,
        displayName: `${firstName} Scope-${suffix}`,
        organizationId,
      },
    })
    expect(res.status(), `creating person in ${organizationId} should succeed`).toBe(201)
    const body = await readJsonSafe<{ id?: string; entityId?: string }>(res)
    const id = expectId(body?.id ?? body?.entityId, 'person fixture id')
    people.push({ id, organizationId })
    return id
  }

  try {
    const homeOrgId = await createOrganizationFixture(request, superadminToken, {
      name: `QA CRM 14890 Home ${suffix}`,
      tenantId,
    })
    organizations.push(homeOrgId)
    const otherOrgId = await createOrganizationFixture(request, superadminToken, {
      name: `QA CRM 14890 Other ${suffix}`,
      tenantId,
    })
    organizations.push(otherOrgId)
    const outsideOrgId = await createOrganizationFixture(request, superadminToken, {
      name: `QA CRM 14890 Outside ${suffix}`,
      tenantId,
    })
    organizations.push(outsideOrgId)

    const personHomeId = await createPersonInOrg(homeOrgId, 'HomePerson')
    const personOtherId = await createPersonInOrg(otherOrgId, 'OtherPerson')

    // Seed one baseline activity in Home Org to verify cross-org isolation on GET/PUT/DELETE.
    const seededHomeSubject = `Seeded Home Activity ${suffix}`
    const seededHomeRes = await apiRequest(request, 'POST', '/api/customers/activities', {
      token: superadminToken,
      headers: selectOrg(homeOrgId),
      data: { entityId: personHomeId, activityType: 'call', subject: seededHomeSubject },
    })
    expect(seededHomeRes.status(), 'seeding home activity should return 201').toBe(201)
    const seededHomeBody = await readJsonSafe<{ id?: string }>(seededHomeRes)
    const seededHomeActivityId = expectId(seededHomeBody?.id, 'seeded home activity id')
    createdActivities.push({ id: seededHomeActivityId, organizationId: homeOrgId })

    // Actor 1: Home org = homeOrgId, but permissions are restricted strictly to otherOrgId.
    const orgBOnlyToken = await createActor('orgb-only', homeOrgId, [
      {
        features: [
          'customers.activities.view',
          'customers.activities.manage',
          'customers.people.view',
        ],
        organizations: [otherOrgId],
      },
    ])
    expect(getTokenContext(orgBOnlyToken)).toEqual({ tenantId, organizationId: homeOrgId })

    // Actor 2: Home org = homeOrgId, view in both orgs, manage ONLY in otherOrgId.
    const splitOrgManagerToken = await createActor('split-mgr', homeOrgId, [
      {
        features: ['customers.activities.view', 'customers.people.view'],
        organizations: [homeOrgId, otherOrgId],
      },
      {
        features: ['customers.activities.manage'],
        organizations: [otherOrgId],
      },
    ])

    // Actor 3: Home org = homeOrgId, permissions strictly in homeOrgId (used to verify 422 on stale/inaccessible selection).
    const homeOrgOnlyToken = await createActor('home-only', homeOrgId, [
      {
        features: [
          'customers.activities.view',
          'customers.activities.manage',
          'customers.people.view',
        ],
        organizations: [homeOrgId],
      },
    ])

    // Actor 4: Explicitly empty organization scope (organizations: []).
    const emptyScopeToken = await createActor('empty-scope', homeOrgId, [
      {
        features: ['customers.activities.view', 'customers.activities.manage'],
        organizations: [],
      },
    ])

    // Actor 5: Non-superadmin unrestricted actor (organizations: null, homeOrg = homeOrgId).
    const unrestrictedActorToken = await createActor('unrestricted', homeOrgId, [
      {
        features: [
          'customers.activities.view',
          'customers.activities.manage',
          'customers.people.view',
        ],
        organizations: null,
      },
    ])

    // 1. orgBOnlyToken under selected otherOrgId creates, reads, updates, and deletes in otherOrgId.
    const createdOtherSubject = `OrgB Activity ${suffix}`
    const createOtherRes = await apiRequest(request, 'POST', '/api/customers/activities', {
      token: orgBOnlyToken,
      headers: selectOrg(otherOrgId),
      data: { entityId: personOtherId, activityType: 'call', subject: createdOtherSubject },
    })
    expect(createOtherRes.status(), 'POST /api/customers/activities in authorized Org B should return 201').toBe(201)
    expect(createOtherRes.headers()['deprecation']).toBe('true')
    const createOtherBody = await readJsonSafe<{ id?: string }>(createOtherRes)
    const createdOtherActivityId = expectId(createOtherBody?.id, 'created other org activity id')
    createdActivities.push({ id: createdOtherActivityId, organizationId: otherOrgId })

    const otherListRes = await apiRequest(request, 'GET', '/api/customers/activities?page=1&pageSize=100', {
      token: orgBOnlyToken,
      headers: selectOrg(otherOrgId),
    })
    expect(otherListRes.status()).toBe(200)
    const otherListBody = await readJsonSafe<{ items?: ActivityItem[] }>(otherListRes)
    const otherActivityIds = (otherListBody?.items ?? []).map((item) => item.id)
    expect(otherActivityIds).toContain(createdOtherActivityId)
    expect(otherActivityIds).not.toContain(seededHomeActivityId)

    // 2. orgBOnlyToken selecting otherOrgId cannot target personHomeId on POST,
    // nor mutate seededHomeActivityId on PUT or DELETE.
    const crossOrgPostRes = await apiRequest(request, 'POST', '/api/customers/activities', {
      token: orgBOnlyToken,
      headers: selectOrg(otherOrgId),
      data: { entityId: personHomeId, activityType: 'call', subject: `Cross Org Attack ${suffix}` },
    })
    expect([400, 403, 404]).toContain(crossOrgPostRes.status())

    const crossOrgPutRes = await apiRequest(request, 'PUT', '/api/customers/activities', {
      token: orgBOnlyToken,
      headers: selectOrg(otherOrgId),
      data: { id: seededHomeActivityId, subject: `Mutated Home ${suffix}` },
    })
    expect([403, 404]).toContain(crossOrgPutRes.status())

    const crossOrgDeleteRes = await apiRequest(request, 'DELETE', '/api/customers/activities', {
      token: orgBOnlyToken,
      headers: selectOrg(otherOrgId),
      data: { id: seededHomeActivityId },
    })
    expect([403, 404]).toContain(crossOrgDeleteRes.status())

    // 3. Under All organizations (__all__), neither orgBOnlyToken nor splitOrgManagerToken
    // may fall back to unauthorized home auth.orgId (homeOrgId) to create an activity on personHomeId.
    for (const [actorLabel, actorToken] of [
      ['orgBOnly', orgBOnlyToken],
      ['splitOrgManager', splitOrgManagerToken],
    ] as const) {
      const allOrgsHomePostRes = await apiRequest(request, 'POST', '/api/customers/activities', {
        token: actorToken,
        headers: selectAllOrgs,
        data: {
          entityId: personHomeId,
          activityType: 'call',
          subject: `Unauthorized Home Fallback ${actorLabel} ${suffix}`,
        },
      })
      expect(
        [400, 403, 404, 422],
        `${actorLabel} POST /api/customers/activities under __all__ must not fall back to homeOrgId`,
      ).toContain(allOrgsHomePostRes.status())
    }

    // 3b. Under All organizations (__all__), orgBOnlyToken (whose home org is unauthorized homeOrgId)
    // can still read Org B activities (and NOT homeOrgId) and create an activity on authorized personOtherId.
    const orgBAllOrgsGetRes = await apiRequest(request, 'GET', '/api/customers/activities?page=1&pageSize=100', {
      token: orgBOnlyToken,
      headers: selectAllOrgs,
    })
    expect(orgBAllOrgsGetRes.status(), 'orgBOnly GET under __all__ should return 200').toBe(200)
    const orgBAllOrgsIds = ((await readJsonSafe<{ items?: ActivityItem[] }>(orgBAllOrgsGetRes))?.items ?? []).map((item) => item.id)
    expect(orgBAllOrgsIds).toContain(createdOtherActivityId)
    expect(orgBAllOrgsIds).not.toContain(seededHomeActivityId)

    const orgBAllOrgsPostRes = await apiRequest(request, 'POST', '/api/customers/activities', {
      token: orgBOnlyToken,
      headers: selectAllOrgs,
      data: { entityId: personOtherId, activityType: 'call', subject: `OrgB AllOrgs Activity ${suffix}` },
    })
    expect(orgBAllOrgsPostRes.status(), 'orgBOnly POST under __all__ targeting authorized personOtherId should return 201').toBe(201)
    const orgBAllOrgsBody = await readJsonSafe<{ id?: string }>(orgBAllOrgsPostRes)
    const orgBAllOrgsActivityId = expectId(orgBAllOrgsBody?.id, 'orgB all-orgs activity id')
    createdActivities.push({ id: orgBAllOrgsActivityId, organizationId: otherOrgId })

    // 3c. Non-superadmin unrestricted actor (organizations: null, homeOrg = homeOrgId) under __all__
    // reads across orgs and creates an activity on personOtherId (derived from entity org, not auth.orgId).
    const unrestrictedAllOrgsGetRes = await apiRequest(
      request,
      'GET',
      '/api/customers/activities?page=1&pageSize=100&sortField=createdAt&sortDir=desc',
      {
        token: unrestrictedActorToken,
        headers: selectAllOrgs,
      },
    )
    expect(unrestrictedAllOrgsGetRes.status(), 'unrestricted GET under __all__ should return 200').toBe(200)
    const unrestrictedAllOrgsIds = ((await readJsonSafe<{ items?: ActivityItem[] }>(unrestrictedAllOrgsGetRes))?.items ?? []).map((item) => item.id)
    expect(unrestrictedAllOrgsIds).toContain(seededHomeActivityId)
    expect(unrestrictedAllOrgsIds).toContain(createdOtherActivityId)

    const unrestrictedHomeEntityActivities = await listActivitiesForEntity(
      request,
      unrestrictedActorToken,
      personHomeId,
      selectAllOrgs,
    )
    expect(unrestrictedHomeEntityActivities.map((item) => item.id)).toContain(seededHomeActivityId)
    const unrestrictedOtherEntityActivities = await listActivitiesForEntity(
      request,
      unrestrictedActorToken,
      personOtherId,
      selectAllOrgs,
    )
    expect(unrestrictedOtherEntityActivities.map((item) => item.id)).toContain(createdOtherActivityId)

    const unrestrictedAllOrgsPostRes = await apiRequest(request, 'POST', '/api/customers/activities', {
      token: unrestrictedActorToken,
      headers: selectAllOrgs,
      data: { entityId: personOtherId, activityType: 'call', subject: `Unrestricted AllOrgs OrgB Activity ${suffix}` },
    })
    expect(unrestrictedAllOrgsPostRes.status(), 'unrestricted POST under __all__ targeting personOtherId should return 201').toBe(201)
    const unrestrictedAllOrgsBody = await readJsonSafe<{ id?: string }>(unrestrictedAllOrgsPostRes)
    const unrestrictedActivityId = expectId(unrestrictedAllOrgsBody?.id, 'unrestricted all-orgs activity id')
    createdActivities.push({ id: unrestrictedActivityId, organizationId: otherOrgId })

    // 4. Feature-scope-rejected selection: splitOrgManagerToken has view in homeOrgId, manage ONLY in otherOrgId.
    // Writes targeting homeOrgId must fail closed with 403 and must NOT clear om_selected_org.
    for (const [method, data] of [
      ['POST', { entityId: personHomeId, activityType: 'call', subject: `Split Deny Post ${suffix}` }],
      ['PUT', { id: seededHomeActivityId, subject: `Split Deny Put ${suffix}` }],
      ['DELETE', { id: seededHomeActivityId }],
    ] as const) {
      const featureDeniedRes = await apiRequest(request, method, '/api/customers/activities', {
        token: splitOrgManagerToken,
        headers: selectOrg(homeOrgId),
        data,
      })
      expect(featureDeniedRes.status(), `${method} in feature-denied homeOrgId must return 403`).toBe(403)
      expect(featureDeniedRes.headers()['set-cookie'] ?? '').not.toContain('om_selected_org=;')
    }

    // 5. Inaccessible organization selection (selectionRejected):
    // Both homeOrgOnlyToken (homeOrg ∈ allowedIds) and orgBOnlyToken (homeOrg ∉ allowedIds)
    // must get 422 organization_selection_invalid + expired om_selected_org on GET,
    // and 422 organization_selection_invalid WITHOUT clearing om_selected_org on POST/PUT/DELETE.
    for (const [actorLabel, actorToken, entityId, activityId] of [
      ['homeOrgOnly', homeOrgOnlyToken, personHomeId, seededHomeActivityId],
      ['orgBOnly', orgBOnlyToken, personOtherId, createdOtherActivityId],
    ] as const) {
      const rejectedGetRes = await apiRequest(request, 'GET', '/api/customers/activities?page=1&pageSize=10', {
        token: actorToken,
        headers: selectOrg(outsideOrgId),
      })
      expect(rejectedGetRes.status(), `${actorLabel} GET with inaccessible org cookie must return 422`).toBe(422)
      expect(await readJsonSafe<{ code?: string }>(rejectedGetRes)).toMatchObject({
        code: 'organization_selection_invalid',
      })
      expect(rejectedGetRes.headers()['set-cookie'] ?? '').toContain('om_selected_org=; Path=/; Max-Age=0')

      for (const [method, data] of [
        ['POST', { entityId, activityType: 'call', subject: `Rejected Post ${actorLabel} ${suffix}` }],
        ['PUT', { id: activityId, subject: `Rejected Put ${actorLabel} ${suffix}` }],
        ['DELETE', { id: activityId }],
      ] as const) {
        const rejectedWriteRes = await apiRequest(request, method, '/api/customers/activities', {
          token: actorToken,
          headers: selectOrg(outsideOrgId),
          data,
        })
        expect(rejectedWriteRes.status(), `${actorLabel} ${method} with inaccessible org cookie must return 422`).toBe(422)
        expect(await readJsonSafe<{ code?: string }>(rejectedWriteRes)).toMatchObject({
          code: 'organization_selection_invalid',
        })
        expect(rejectedWriteRes.headers()['set-cookie'] ?? '').not.toContain('om_selected_org=;')
      }
    }

    // 6. Explicitly empty organization scope fails closed with 403 on GET, POST, PUT, DELETE.
    const emptyGetRes = await apiRequest(request, 'GET', '/api/customers/activities?page=1&pageSize=10', {
      token: emptyScopeToken,
      headers: selectOrg(homeOrgId),
    })
    expect(emptyGetRes.status(), 'GET with empty org scope must return 403').toBe(403)

    for (const [method, data] of [
      ['POST', { entityId: personHomeId, activityType: 'call', subject: `Empty Post ${suffix}` }],
      ['PUT', { id: seededHomeActivityId, subject: `Empty Put ${suffix}` }],
      ['DELETE', { id: seededHomeActivityId }],
    ] as const) {
      const emptyWriteRes = await apiRequest(request, method, '/api/customers/activities', {
        token: emptyScopeToken,
        headers: selectOrg(homeOrgId),
        data,
      })
      expect(emptyWriteRes.status(), `${method} with empty org scope must return 403`).toBe(403)
    }

    // 7. Superadmin under All organizations (__all__) can still create an activity on personOtherId
    // (derived from target entity's organization rather than falling back to auth.orgId).
    const superadminAllOrgsSubject = `Superadmin AllOrgs OrgB Activity ${suffix}`
    const superadminAllOrgsRes = await apiRequest(request, 'POST', '/api/customers/activities', {
      token: superadminToken,
      headers: selectAllOrgs,
      data: { entityId: personOtherId, activityType: 'call', subject: superadminAllOrgsSubject },
    })
    expect(
      superadminAllOrgsRes.status(),
      'superadmin POST /api/customers/activities under __all__ should resolve entity org',
    ).toBe(201)
    const superadminAllOrgsBody = await readJsonSafe<{ id?: string }>(superadminAllOrgsRes)
    const superadminActivityId = expectId(superadminAllOrgsBody?.id, 'superadmin activity id')
    createdActivities.push({ id: superadminActivityId, organizationId: otherOrgId })

    // Verify superadmin stale org cookie returns 422 (clears cookie on GET only, keeps cookie on POST).
    const nonexistentOrgId = randomUUID()
    const staleGetRes = await apiRequest(request, 'GET', '/api/customers/activities?page=1&pageSize=10', {
      token: superadminToken,
      headers: selectOrg(nonexistentOrgId),
    })
    expect(staleGetRes.status(), 'superadmin GET with nonexistent org cookie must return 422').toBe(422)
    expect(staleGetRes.headers()['set-cookie'] ?? '').toContain('om_selected_org=; Path=/; Max-Age=0')

    const stalePostRes = await apiRequest(request, 'POST', '/api/customers/activities', {
      token: superadminToken,
      headers: selectOrg(nonexistentOrgId),
      data: { entityId: personOtherId, activityType: 'call', subject: `Stale Org Post ${suffix}` },
    })
    expect(stalePostRes.status(), 'superadmin POST with nonexistent org cookie must return 422').toBe(422)
    expect(stalePostRes.headers()['set-cookie'] ?? '').not.toContain('om_selected_org=;')

    // 8. Verify homeOrgId still contains ONLY the original seeded activity with its original subject.
    const homeActivitiesAfter = await listActivitiesForEntity(request, superadminToken, personHomeId, selectOrg(homeOrgId))
    expect(homeActivitiesAfter).toHaveLength(1)
    expect(homeActivitiesAfter[0]?.id).toBe(seededHomeActivityId)
    expect(homeActivitiesAfter[0]?.subject).toBe(seededHomeSubject)

    // 9. orgBOnlyToken can update and delete its own Org B activity.
    const updateOtherRes = await apiRequest(request, 'PUT', '/api/customers/activities', {
      token: orgBOnlyToken,
      headers: selectOrg(otherOrgId),
      data: { id: createdOtherActivityId, subject: `Updated OrgB Activity ${suffix}` },
    })
    expect(updateOtherRes.status()).toBe(200)

    const deleteOtherRes = await apiRequest(request, 'DELETE', '/api/customers/activities', {
      token: orgBOnlyToken,
      headers: selectOrg(otherOrgId),
      data: { id: createdOtherActivityId },
    })
    expect(deleteOtherRes.status()).toBe(200)
  } finally {
    for (const activity of createdActivities) {
      await apiRequest(request, 'DELETE', '/api/customers/activities', {
        token: superadminToken,
        headers: selectOrg(activity.organizationId),
        data: { id: activity.id },
      }).catch(() => undefined)
    }
    for (const person of people) {
      await apiRequest(request, 'DELETE', `/api/customers/people?id=${encodeURIComponent(person.id)}`, {
        token: superadminToken,
        headers: selectOrg(person.organizationId),
      }).catch(() => undefined)
      await deleteEntityIfExists(request, superadminToken, '/api/customers/people', person.id).catch(() => undefined)
    }
    for (const userId of users) {
      await deleteUserIfExists(request, superadminToken, userId).catch(() => undefined)
    }
    for (const roleId of roles) {
      await deleteRoleIfExists(request, superadminToken, roleId).catch(() => undefined)
    }
    for (const orgId of organizations) {
      await deleteOrganizationIfExists(request, superadminToken, orgId).catch(() => undefined)
    }
  }
})
