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
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { dealStatusReclassificationErrorSchema } from '../data/dealStatusVocabulary'

export const integrationMeta = {
  dependsOnModules: ['auth', 'directory', 'customers'],
}

type TodoItem = {
  id?: string
  todoId?: string
  todoTitle?: string | null
  organizationId?: string
}

type VocabularyPayload = {
  vocabulary: { won: string[]; lost: string[]; closed: string[] }
  source: 'tenant' | 'env' | 'default'
  updatedAt: string | null
}

async function listTodosForEntity(
  request: APIRequestContext,
  token: string,
  entityId: string,
  headers?: Record<string, string>,
): Promise<TodoItem[]> {
  const res = await apiRequest(
    request,
    'GET',
    `/api/customers/todos?entityId=${encodeURIComponent(entityId)}&page=1&pageSize=100`,
    { token, ...(headers ? { headers } : {}) },
  )
  expect(res.status(), `GET /api/customers/todos for entity ${entityId} should return 200`).toBe(200)
  const body = await readJsonSafe<{ items?: TodoItem[] }>(res)
  return body?.items ?? []
}

test('TC-CRM-14764: customers todos and deal-status-vocabulary enforce authorized organization scope', async ({ request }) => {
  const superadminToken = await getAuthToken(request, 'superadmin')
  const { tenantId } = getTokenContext(superadminToken)
  expectId(tenantId, 'superadmin token should carry a tenant')

  const suffix = randomUUID().slice(0, 8)
  const organizations: string[] = []
  const roles: string[] = []
  const users: string[] = []
  const people: Array<{ id: string; organizationId: string }> = []
  const createdTodos: Array<{ id: string; organizationId: string }> = []

  let initialVocabulary: VocabularyPayload | null = null
  let vocabularyMutated = false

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
        name: `crm-14764-${label}-${idx}-${suffix}`,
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
    const email = `crm-14764-${label}-${suffix}@example.com`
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
      name: `QA CRM 14764 Home ${suffix}`,
      tenantId,
    })
    organizations.push(homeOrgId)
    const otherOrgId = await createOrganizationFixture(request, superadminToken, {
      name: `QA CRM 14764 Other ${suffix}`,
      tenantId,
    })
    organizations.push(otherOrgId)
    const outsideOrgId = await createOrganizationFixture(request, superadminToken, {
      name: `QA CRM 14764 Outside ${suffix}`,
      tenantId,
    })
    organizations.push(outsideOrgId)

    const personHomeId = await createPersonInOrg(homeOrgId, 'HomePerson')
    const personOtherId = await createPersonInOrg(otherOrgId, 'OtherPerson')

    // Seed one baseline todo in Home Org so we can assert cross-org isolation on GET/PUT/DELETE.
    const seededHomeTodoTitle = `Seeded Home Todo ${suffix}`
    const seededHomeTodoRes = await apiRequest(request, 'POST', '/api/customers/todos', {
      token: superadminToken,
      headers: selectOrg(homeOrgId),
      data: { entityId: personHomeId, title: seededHomeTodoTitle },
    })
    expect(seededHomeTodoRes.status(), 'seeding home todo should return 201').toBe(201)
    const seededHomeTodoBody = await readJsonSafe<{ todoId?: string; linkId?: string }>(seededHomeTodoRes)
    const seededHomeTodoId = expectId(seededHomeTodoBody?.todoId ?? seededHomeTodoBody?.linkId, 'seeded home todo id')
    createdTodos.push({ id: seededHomeTodoId, organizationId: homeOrgId })

    // Actor 1: Home org = homeOrgId, but permissions are restricted strictly to otherOrgId.
    const orgBOnlyToken = await createActor('orgb-only', homeOrgId, [
      {
        features: [
          'customers.interactions.view',
          'customers.interactions.manage',
          'customers.people.view',
          'customers.deals.view',
          'customers.deals.manage',
        ],
        organizations: [otherOrgId],
      },
    ])
    expect(getTokenContext(orgBOnlyToken)).toEqual({ tenantId, organizationId: homeOrgId })

    // Actor 2: Home org = homeOrgId, view in both orgs, manage ONLY in otherOrgId.
    const splitOrgManagerToken = await createActor('split-mgr', homeOrgId, [
      {
        features: ['customers.interactions.view', 'customers.people.view'],
        organizations: [homeOrgId, otherOrgId],
      },
      {
        features: ['customers.interactions.manage'],
        organizations: [otherOrgId],
      },
    ])

    // Actor 3: Home org = homeOrgId has deals.view; otherOrgId has only people.view (NO deals.view).
    const homeDealsViewerOnlyToken = await createActor('home-deals-view', homeOrgId, [
      {
        features: ['customers.deals.view'],
        organizations: [homeOrgId],
      },
      {
        features: ['customers.people.view'],
        organizations: [otherOrgId],
      },
    ])

    // Actor 4: Home org = homeOrgId, tenant-wide deals.view + deals.manage (organizations: null).
    const tenantDealsManagerToken = await createActor('tenant-deals-mgr', homeOrgId, [
      {
        features: ['customers.deals.view', 'customers.deals.manage'],
        organizations: null,
      },
    ])

    // ─── 1. /api/customers/todos organization-scope checks ───────────────────────────

    // 1a. orgBOnlyToken under selected otherOrgId creates, reads, updates, and deletes in otherOrgId.
    const createdOtherTitle = `OrgB Todo ${suffix}`
    const createOtherRes = await apiRequest(request, 'POST', '/api/customers/todos', {
      token: orgBOnlyToken,
      headers: selectOrg(otherOrgId),
      data: { entityId: personOtherId, title: createdOtherTitle },
    })
    expect(createOtherRes.status(), 'POST /api/customers/todos in authorized Org B should return 201').toBe(201)
    expect(createOtherRes.headers()['deprecation']).toBe('true')
    const createOtherBody = await readJsonSafe<{ todoId?: string; linkId?: string }>(createOtherRes)
    const createdOtherTodoId = expectId(createOtherBody?.todoId ?? createOtherBody?.linkId, 'created other org todo id')
    createdTodos.push({ id: createdOtherTodoId, organizationId: otherOrgId })

    const otherListRes = await apiRequest(request, 'GET', '/api/customers/todos?page=1&pageSize=100', {
      token: orgBOnlyToken,
      headers: selectOrg(otherOrgId),
    })
    expect(otherListRes.status()).toBe(200)
    const otherListBody = await readJsonSafe<{ items?: TodoItem[] }>(otherListRes)
    const otherTodoIds = (otherListBody?.items ?? []).map((item) => item.todoId ?? item.id)
    expect(otherTodoIds).toContain(createdOtherTodoId)
    expect(otherTodoIds).not.toContain(seededHomeTodoId)

    // 1b. orgBOnlyToken selecting otherOrgId cannot target personHomeId (in homeOrgId) on POST,
    // nor mutate seededHomeTodoId on PUT or DELETE.
    const crossOrgPostRes = await apiRequest(request, 'POST', '/api/customers/todos', {
      token: orgBOnlyToken,
      headers: selectOrg(otherOrgId),
      data: { entityId: personHomeId, title: `Cross Org Attack ${suffix}` },
    })
    expect([400, 403, 404]).toContain(crossOrgPostRes.status())

    const crossOrgPutRes = await apiRequest(request, 'PUT', '/api/customers/todos', {
      token: orgBOnlyToken,
      headers: selectOrg(otherOrgId),
      data: { id: seededHomeTodoId, title: `Mutated Home ${suffix}` },
    })
    expect([403, 404]).toContain(crossOrgPutRes.status())

    const crossOrgDeleteRes = await apiRequest(request, 'DELETE', '/api/customers/todos', {
      token: orgBOnlyToken,
      headers: selectOrg(otherOrgId),
      data: { id: seededHomeTodoId },
    })
    expect([403, 404]).toContain(crossOrgDeleteRes.status())

    // 1c. Under All organizations (__all__), neither orgBOnlyToken nor splitOrgManagerToken
    // may fall back to unauthorized home auth.orgId (homeOrgId) to create a todo on personHomeId.
    for (const [actorLabel, actorToken] of [
      ['orgBOnly', orgBOnlyToken],
      ['splitOrgManager', splitOrgManagerToken],
    ] as const) {
      const allOrgsHomePostRes = await apiRequest(request, 'POST', '/api/customers/todos', {
        token: actorToken,
        headers: selectAllOrgs,
        data: { entityId: personHomeId, title: `Unauthorized Home Fallback ${actorLabel} ${suffix}` },
      })
      expect(
        [400, 403, 404, 422],
        `${actorLabel} POST /api/customers/todos under __all__ must not fall back to homeOrgId`,
      ).toContain(allOrgsHomePostRes.status())
    }

    // 1d. Selecting unauthorized homeOrgId or outsideOrgId is rejected on POST/PUT/DELETE.
    for (const deniedOrgId of [homeOrgId, outsideOrgId]) {
      const postDenied = await apiRequest(request, 'POST', '/api/customers/todos', {
        token: orgBOnlyToken,
        headers: selectOrg(deniedOrgId),
        data: { entityId: personHomeId, title: `Denied Org ${suffix}` },
      })
      expect([403, 422]).toContain(postDenied.status())
    }

    // Verify homeOrgId still contains ONLY the original seeded todo with its original title.
    const homeTodosAfter = await listTodosForEntity(request, superadminToken, personHomeId, selectOrg(homeOrgId))
    expect(homeTodosAfter).toHaveLength(1)
    expect(homeTodosAfter[0]?.todoId ?? homeTodosAfter[0]?.id).toBe(seededHomeTodoId)
    expect(homeTodosAfter[0]?.todoTitle).toBe(seededHomeTodoTitle)

    // 1e. Superadmin under All organizations (__all__) can still create a todo on personOtherId
    // (resolved from target entity's organization rather than failing on missing auth.orgId).
    const superadminAllOrgsTitle = `Superadmin AllOrgs OrgB Todo ${suffix}`
    const superadminAllOrgsRes = await apiRequest(request, 'POST', '/api/customers/todos', {
      token: superadminToken,
      headers: selectAllOrgs,
      data: { entityId: personOtherId, title: superadminAllOrgsTitle },
    })
    expect(superadminAllOrgsRes.status(), 'superadmin POST /api/customers/todos under __all__ should resolve entity org').toBe(201)
    const superadminAllOrgsBody = await readJsonSafe<{ todoId?: string; linkId?: string }>(superadminAllOrgsRes)
    const superadminTodoId = expectId(superadminAllOrgsBody?.todoId ?? superadminAllOrgsBody?.linkId, 'superadmin todo id')
    createdTodos.push({ id: superadminTodoId, organizationId: otherOrgId })

    // 1f. orgBOnlyToken can update and delete its own Org B todo.
    const updateOtherRes = await apiRequest(request, 'PUT', '/api/customers/todos', {
      token: orgBOnlyToken,
      headers: selectOrg(otherOrgId),
      data: { id: createdOtherTodoId, title: `Updated OrgB Todo ${suffix}`, isDone: true },
    })
    expect(updateOtherRes.status()).toBe(200)

    const deleteOtherRes = await apiRequest(request, 'DELETE', '/api/customers/todos', {
      token: orgBOnlyToken,
      headers: selectOrg(otherOrgId),
      data: { id: createdOtherTodoId },
    })
    expect(deleteOtherRes.status()).toBe(200)

    // ─── 2. /api/customers/settings/deal-status-vocabulary organization-scope checks ─

    // Baseline read as superadmin under All organizations (must remain 200).
    const superadminVocabRes = await apiRequest(
      request,
      'GET',
      '/api/customers/settings/deal-status-vocabulary',
      { token: superadminToken, headers: selectAllOrgs },
    )
    expect(superadminVocabRes.status(), 'superadmin GET deal-status-vocabulary under __all__ should return 200').toBe(200)
    initialVocabulary = await readJsonSafe<VocabularyPayload>(superadminVocabRes)
    expect(initialVocabulary?.vocabulary).toBeTruthy()

    // 2a. orgBOnlyToken has customers.deals.view ONLY in otherOrgId (NOT homeOrgId).
    // Selecting otherOrgId MUST succeed (200) — previously failed 403 because resolveContext checked raw home auth.orgId.
    const orgBGetVocabRes = await apiRequest(
      request,
      'GET',
      '/api/customers/settings/deal-status-vocabulary',
      { token: orgBOnlyToken, headers: selectOrg(otherOrgId) },
    )
    expect(orgBGetVocabRes.status(), 'GET deal-status-vocabulary in authorized Org B must return 200').toBe(200)

    // Selecting unauthorized homeOrgId or outsideOrgId must fail closed (403/422).
    for (const deniedOrgId of [homeOrgId, outsideOrgId]) {
      const deniedGetRes = await apiRequest(
        request,
        'GET',
        '/api/customers/settings/deal-status-vocabulary',
        { token: orgBOnlyToken, headers: selectOrg(deniedOrgId) },
      )
      expect([403, 422]).toContain(deniedGetRes.status())
    }

    // 2b. homeDealsViewerOnlyToken has deals.view in homeOrgId, NOT in otherOrgId.
    const homeViewerAllowed = await apiRequest(
      request,
      'GET',
      '/api/customers/settings/deal-status-vocabulary',
      { token: homeDealsViewerOnlyToken, headers: selectOrg(homeOrgId) },
    )
    expect(homeViewerAllowed.status()).toBe(200)

    const homeViewerDeniedInOther = await apiRequest(
      request,
      'GET',
      '/api/customers/settings/deal-status-vocabulary',
      { token: homeDealsViewerOnlyToken, headers: selectOrg(otherOrgId) },
    )
    expect(homeViewerDeniedInOther.status(), 'GET deal-status-vocabulary must deny Org B when deals.view is only in homeOrgId').toBe(403)

    // 2c. Partial-organization manager (orgBOnlyToken) is denied on PUT (403).
    const partialPutRes = await apiRequest(
      request,
      'PUT',
      '/api/customers/settings/deal-status-vocabulary',
      {
        token: orgBOnlyToken,
        headers: selectOrg(otherOrgId),
        data: { vocabulary: initialVocabulary!.vocabulary },
      },
    )
    expect(partialPutRes.status()).toBe(403)

    // 2d. Tenant-wide deals manager selecting otherOrgId (different from homeOrgId) succeeds on GET and PUT.
    const tenantMgrGetRes = await apiRequest(
      request,
      'GET',
      '/api/customers/settings/deal-status-vocabulary',
      { token: tenantDealsManagerToken, headers: selectOrg(otherOrgId) },
    )
    expect(tenantMgrGetRes.status()).toBe(200)
    const currentVocab = await readJsonSafe<VocabularyPayload>(tenantMgrGetRes)
    const updatedVocab = {
      won: Array.from(new Set([...(currentVocab?.vocabulary.won ?? ['won']), `signed_${suffix}`])),
      lost: currentVocab?.vocabulary.lost ?? ['lost'],
      closed: currentVocab?.vocabulary.closed ?? ['closed'],
    }
    const tenantMgrPutRes = await apiRequest(
      request,
      'PUT',
      '/api/customers/settings/deal-status-vocabulary',
      {
        token: tenantDealsManagerToken,
        headers: {
          ...selectOrg(otherOrgId),
          ...(currentVocab?.updatedAt ? { [OPTIMISTIC_LOCK_HEADER_NAME]: currentVocab.updatedAt } : {}),
        },
        data: { vocabulary: updatedVocab },
      },
    )
    expect(tenantMgrPutRes.status(), 'tenant-wide deals manager PUT in selected Org B should return 200').toBe(200)
    vocabularyMutated = true
    const savedVocab = await readJsonSafe<VocabularyPayload>(tenantMgrPutRes)
    expect(savedVocab?.vocabulary.won).toContain(`signed_${suffix}`)
  } finally {
    if (vocabularyMutated && initialVocabulary) {
      const latestRes = await apiRequest(
        request,
        'GET',
        '/api/customers/settings/deal-status-vocabulary',
        { token: superadminToken, headers: selectAllOrgs },
      ).catch(() => null)
      const latest = latestRes && latestRes.ok() ? await readJsonSafe<VocabularyPayload>(latestRes) : null
      const restoreBody = initialVocabulary.source === 'tenant'
        ? { vocabulary: initialVocabulary.vocabulary }
        : { vocabulary: null }
      const restoreHeaders = {
        ...selectAllOrgs,
        ...(latest?.updatedAt ? { [OPTIMISTIC_LOCK_HEADER_NAME]: latest.updatedAt } : {}),
      }
      const restoreRes = await apiRequest(request, 'PUT', '/api/customers/settings/deal-status-vocabulary', {
        token: superadminToken,
        headers: restoreHeaders,
        data: restoreBody,
      }).catch(() => null)
      if (restoreRes && restoreRes.status() === 409) {
        const preview = dealStatusReclassificationErrorSchema.safeParse(await readJsonSafe(restoreRes))
        if (preview.success) {
          await apiRequest(request, 'PUT', '/api/customers/settings/deal-status-vocabulary', {
            token: superadminToken,
            headers: restoreHeaders,
            data: { ...restoreBody, reclassificationConfirmation: { fingerprint: preview.data.impact.fingerprint } },
          }).catch(() => undefined)
        }
      }
    }
    for (const todo of createdTodos) {
      await apiRequest(request, 'DELETE', '/api/customers/todos', {
        token: superadminToken,
        headers: selectOrg(todo.organizationId),
        data: { id: todo.id },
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
