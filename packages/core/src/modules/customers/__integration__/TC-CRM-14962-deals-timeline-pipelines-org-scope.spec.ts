import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  addBuckets,
  addDays,
  alignToBucketStart,
  toUtcDateKey,
} from '@open-mercato/core/modules/customers/lib/dealsTimeline'
import type { DealTimelineResponse } from '@open-mercato/core/modules/customers/lib/dealsTimelineTypes'

/**
 * TC-CRM-14962: GET /api/customers/deals/timeline?groupBy=stage organization-scoped customers.pipelines.view
 * Issue: #14962
 *
 * Verifies that under "All organizations", stage-lane pipeline metadata (pipeline names, stage order,
 * empty stages, tones) is loaded only for organizations where the caller holds `customers.pipelines.view`.
 * Exercises:
 * 1. Multi-org deals scope with `customers.pipelines.view` in Org A only
 * 2. Multi-org deals scope with `customers.pipelines.view` in Org B only (reverse organization order)
 * 3. Unrestricted (all-organizations) deals scope with `customers.pipelines.view` in Org A only
 * 4. Negative control without `customers.pipelines.view` in any organization
 */

export const integrationMeta = {
  dependsOnModules: ['customers', 'auth', 'directory'],
}

const TIMELINE_PATH = '/api/customers/deals/timeline'
const PIPELINES_PATH = '/api/customers/pipelines'
const STAGES_PATH = '/api/customers/pipeline-stages'
const DEALS_PATH = '/api/customers/deals'

function orgScopeCookie(tenantId: string, selectedOrg: string): string {
  return `om_selected_tenant=${tenantId}; om_selected_org=${selectedOrg}`
}

async function postScoped(
  request: APIRequestContext,
  token: string,
  tenantId: string,
  organizationId: string,
  path: string,
  data: Record<string, unknown>,
): Promise<string> {
  const response = await apiRequest(request, 'POST', path, {
    token,
    headers: { Cookie: orgScopeCookie(tenantId, organizationId) },
    data,
  })
  const body = await readJsonSafe<Record<string, unknown>>(response)
  expect(response.ok(), `POST ${path} in org ${organizationId} failed: ${response.status()} ${JSON.stringify(body)}`).toBeTruthy()
  const id = body?.id ?? body?.dealId ?? body?.pipelineId ?? body?.stageId
  return expectId(id, `POST ${path} should return an id`)
}

async function deleteScopedByQuery(
  request: APIRequestContext,
  token: string,
  tenantId: string,
  organizationId: string,
  path: string,
  id: string | null,
): Promise<void> {
  if (!id) return
  await apiRequest(request, 'DELETE', `${path}?id=${encodeURIComponent(id)}`, {
    token,
    headers: { Cookie: orgScopeCookie(tenantId, organizationId) },
  }).catch(() => undefined)
}

async function deleteScopedByBody(
  request: APIRequestContext,
  token: string,
  tenantId: string,
  organizationId: string,
  path: string,
  id: string | null,
): Promise<void> {
  if (!id) return
  await apiRequest(request, 'DELETE', path, {
    token,
    headers: { Cookie: orgScopeCookie(tenantId, organizationId) },
    data: { id },
  }).catch(() => undefined)
}

test('TC-CRM-14962 deals timeline stage lanes only expose pipeline metadata for organizations with customers.pipelines.view', async ({
  request,
  playwright,
  baseURL,
}) => {
  test.slow()
  const marker = randomUUID().slice(0, 8)
  const password = `Aa1!${randomUUID()}`
  const adminToken = await getAuthToken(request, 'admin')
  const superToken = await getAuthToken(request, 'superadmin')
  const { tenantId, organizationId: orgA } = getTokenContext(adminToken)
  expect(tenantId).toBeTruthy()
  expect(orgA).toBeTruthy()

  const todayKey = toUtcDateKey(new Date()) as string
  const from = addBuckets(alignToBucketStart(todayKey, 'week'), 'week', 1)
  const bearerRequest = await playwright.request.newContext({ baseURL })

  const loginIsolated = async (email: string): Promise<string> => {
    const loginContext = await playwright.request.newContext({ baseURL })
    try {
      return await getAuthToken(loginContext, email, password)
    } finally {
      await loginContext.dispose()
    }
  }

  let orgB: string | null = null
  let pipelineA: string | null = null
  let pipelineB: string | null = null
  let stageAActive: string | null = null
  let stageAEmpty: string | null = null
  let stageBActive: string | null = null
  let stageBEmpty: string | null = null
  let dealA: string | null = null
  let dealB: string | null = null
  let dealsRoleId: string | null = null
  let dealsGlobalRoleId: string | null = null
  let pipelinesOrgARoleId: string | null = null
  let pipelinesOrgBRoleId: string | null = null
  let globalUnrestrictedRoleId: string | null = null
  let userOnlyOrgAId: string | null = null
  let userOnlyOrgBId: string | null = null
  let userGlobalDealsOrgAPipelinesId: string | null = null
  let userNoPipelinesId: string | null = null

  const pipelineAName = `TC-14962 Pipeline A ${marker}`
  const pipelineBName = `TC-14962 Pipeline B ${marker}`
  const stageAActiveLabel = `TC-14962 Stage A Active ${marker}`
  const stageAEmptyLabel = `TC-14962 Stage A Empty ${marker}`
  const stageBActiveLabel = `TC-14962 Stage B Active ${marker}`
  const stageBEmptyLabel = `TC-14962 Stage B Empty ${marker}`

  try {
    orgB = await createOrganizationFixture(request, superToken, {
      name: `TC-14962 Org B ${marker}`,
      tenantId,
    })

    pipelineA = await postScoped(bearerRequest, superToken, tenantId, orgA, PIPELINES_PATH, { name: pipelineAName })
    stageAActive = await postScoped(bearerRequest, superToken, tenantId, orgA, STAGES_PATH, {
      pipelineId: pipelineA,
      label: stageAActiveLabel,
      order: 0,
    })
    stageAEmpty = await postScoped(bearerRequest, superToken, tenantId, orgA, STAGES_PATH, {
      pipelineId: pipelineA,
      label: stageAEmptyLabel,
      order: 1,
    })
    dealA = await postScoped(bearerRequest, superToken, tenantId, orgA, DEALS_PATH, {
      title: `TC-14962 Deal A ${marker}`,
      pipelineId: pipelineA,
      pipelineStageId: stageAActive,
      status: 'open',
      expectedCloseAt: `${addDays(from, 1)}T00:00:00.000Z`,
    })

    pipelineB = await postScoped(bearerRequest, superToken, tenantId, orgB, PIPELINES_PATH, { name: pipelineBName })
    stageBActive = await postScoped(bearerRequest, superToken, tenantId, orgB, STAGES_PATH, {
      pipelineId: pipelineB,
      label: stageBActiveLabel,
      order: 0,
    })
    stageBEmpty = await postScoped(bearerRequest, superToken, tenantId, orgB, STAGES_PATH, {
      pipelineId: pipelineB,
      label: stageBEmptyLabel,
      order: 1,
    })
    dealB = await postScoped(bearerRequest, superToken, tenantId, orgB, DEALS_PATH, {
      title: `TC-14962 Deal B ${marker}`,
      pipelineId: pipelineB,
      pipelineStageId: stageBActive,
      status: 'open',
      expectedCloseAt: `${addDays(from, 2)}T00:00:00.000Z`,
    })

    dealsRoleId = await createRoleFixture(request, superToken, { name: `TC-14962 Deals Both ${marker}`, tenantId })
    await setRoleAclFeatures(request, superToken, {
      roleId: dealsRoleId,
      features: ['customers.deals.view'],
      organizations: [orgA, orgB],
    })

    dealsGlobalRoleId = await createRoleFixture(request, superToken, { name: `TC-14962 Deals Global ${marker}`, tenantId })
    await setRoleAclFeatures(request, superToken, {
      roleId: dealsGlobalRoleId,
      features: ['customers.deals.view'],
      organizations: null,
    })

    pipelinesOrgARoleId = await createRoleFixture(request, superToken, { name: `TC-14962 Pipelines A ${marker}`, tenantId })
    await setRoleAclFeatures(request, superToken, {
      roleId: pipelinesOrgARoleId,
      features: ['customers.pipelines.view'],
      organizations: [orgA],
    })

    pipelinesOrgBRoleId = await createRoleFixture(request, superToken, { name: `TC-14962 Pipelines B ${marker}`, tenantId })
    await setRoleAclFeatures(request, superToken, {
      roleId: pipelinesOrgBRoleId,
      features: ['customers.pipelines.view'],
      organizations: [orgB],
    })

    globalUnrestrictedRoleId = await createRoleFixture(request, superToken, { name: `TC-14962 Unrestricted ${marker}`, tenantId })
    await setRoleAclFeatures(request, superToken, {
      roleId: globalUnrestrictedRoleId,
      features: ['customers.tags.view'],
      organizations: null,
    })

    const emailA = `tc-14962-org-a-${marker}@example.com`
    userOnlyOrgAId = await createUserFixture(request, superToken, {
      email: emailA,
      password,
      organizationId: orgA,
      roles: [dealsRoleId, pipelinesOrgARoleId, globalUnrestrictedRoleId],
      name: `TC-14962 User A ${marker}`,
    })

    const emailB = `tc-14962-org-b-${marker}@example.com`
    userOnlyOrgBId = await createUserFixture(request, superToken, {
      email: emailB,
      password,
      organizationId: orgB,
      roles: [dealsRoleId, pipelinesOrgBRoleId, globalUnrestrictedRoleId],
      name: `TC-14962 User B ${marker}`,
    })

    const emailGlobalDealsOrgA = `tc-14962-global-a-${marker}@example.com`
    userGlobalDealsOrgAPipelinesId = await createUserFixture(request, superToken, {
      email: emailGlobalDealsOrgA,
      password,
      organizationId: orgB,
      roles: [dealsGlobalRoleId, pipelinesOrgARoleId],
      name: `TC-14962 User Global Deals Org A ${marker}`,
    })

    const emailNone = `tc-14962-none-${marker}@example.com`
    userNoPipelinesId = await createUserFixture(request, superToken, {
      email: emailNone,
      password,
      organizationId: orgA,
      roles: [dealsRoleId, globalUnrestrictedRoleId],
      name: `TC-14962 User None ${marker}`,
    })

    const [tokenA, tokenB, tokenGlobalDealsOrgA, tokenNone] = await Promise.all([
      loginIsolated(emailA),
      loginIsolated(emailB),
      loginIsolated(emailGlobalDealsOrgA),
      loginIsolated(emailNone),
    ])

    const allOrgsHeaders = { Cookie: orgScopeCookie(tenantId, '__all__') }
    const timelineQuery = `${TIMELINE_PATH}?groupBy=stage&bucket=week&from=${from}&columns=2`

    // 1. Multi-org deals scope, permitted to view pipelines in Org A only
    const resA = await apiRequest(bearerRequest, 'GET', timelineQuery, { token: tokenA, headers: allOrgsHeaders })
    expect(resA.status(), 'Org-A pipeline user should receive 200').toBe(200)
    const bodyA = await readJsonSafe<DealTimelineResponse>(resA)
    expect(bodyA).not.toBeNull()

    expect(bodyA?.lanes.find((lane) => lane.key === stageAActive)?.stage, 'permitted org A stage keeps full pipeline metadata').toMatchObject({
      label: stageAActiveLabel,
      pipelineId: pipelineA,
      order: 0,
      pipelineName: pipelineAName,
    })
    expect(bodyA?.lanes.find((lane) => lane.key === stageAEmpty)?.stage, 'permitted org A empty stage is included').toMatchObject({
      label: stageAEmptyLabel,
      pipelineId: pipelineA,
      order: 1,
      pipelineName: pipelineAName,
    })
    expect(bodyA?.lanes.find((lane) => lane.key === stageBEmpty), 'unpermitted org B empty stage must not appear').toBeUndefined()
    const laneBForUserA = bodyA?.lanes.find((lane) => lane.key === stageBActive)
    expect(laneBForUserA, 'deal from org B still renders in a restricted lane').toBeTruthy()
    expect(laneBForUserA?.stage?.pipelineName, 'unpermitted org B pipeline name must not leak').toBeUndefined()
    expect(laneBForUserA?.stage?.order, 'unpermitted org B stage order must not leak').toBeUndefined()
    expect(laneBForUserA?.stage?.tone, 'unpermitted org B stage tone must not leak').toBeUndefined()

    const pipelinesControlA = await apiRequest(bearerRequest, 'GET', PIPELINES_PATH, { token: tokenA, headers: allOrgsHeaders })
    expect(pipelinesControlA.status()).toBe(200)
    const pipelineIdsA = ((await readJsonSafe<{ items?: Array<{ id: string }> }>(pipelinesControlA))?.items ?? []).map((item) => item.id)
    expect(pipelineIdsA).toContain(pipelineA)
    expect(pipelineIdsA).not.toContain(pipelineB)

    // 2. Multi-org deals scope, permitted to view pipelines in Org B only (exercises reverse org order)
    const resB = await apiRequest(bearerRequest, 'GET', timelineQuery, { token: tokenB, headers: allOrgsHeaders })
    expect(resB.status(), 'Org-B pipeline user should receive 200').toBe(200)
    const bodyB = await readJsonSafe<DealTimelineResponse>(resB)
    expect(bodyB).not.toBeNull()

    expect(bodyB?.lanes.find((lane) => lane.key === stageBActive)?.stage, 'permitted org B stage keeps full pipeline metadata').toMatchObject({
      label: stageBActiveLabel,
      pipelineId: pipelineB,
      order: 0,
      pipelineName: pipelineBName,
    })
    expect(bodyB?.lanes.find((lane) => lane.key === stageBEmpty)?.stage, 'permitted org B empty stage is included').toMatchObject({
      label: stageBEmptyLabel,
      pipelineId: pipelineB,
      order: 1,
      pipelineName: pipelineBName,
    })
    expect(bodyB?.lanes.find((lane) => lane.key === stageAEmpty), 'unpermitted org A empty stage must not appear').toBeUndefined()
    const laneAForUserB = bodyB?.lanes.find((lane) => lane.key === stageAActive)
    expect(laneAForUserB, 'deal from org A still renders in a restricted lane').toBeTruthy()
    expect(laneAForUserB?.stage?.pipelineName, 'unpermitted org A pipeline name must not leak').toBeUndefined()
    expect(laneAForUserB?.stage?.order, 'unpermitted org A stage order must not leak').toBeUndefined()
    expect(laneAForUserB?.stage?.tone, 'unpermitted org A stage tone must not leak').toBeUndefined()

    const pipelinesControlB = await apiRequest(bearerRequest, 'GET', PIPELINES_PATH, { token: tokenB, headers: allOrgsHeaders })
    expect(pipelinesControlB.status()).toBe(200)
    const pipelineIdsB = ((await readJsonSafe<{ items?: Array<{ id: string }> }>(pipelinesControlB))?.items ?? []).map((item) => item.id)
    expect(pipelineIdsB).toContain(pipelineB)
    expect(pipelineIdsB).not.toContain(pipelineA)

    // 3. Unrestricted (all-organizations) deals scope with Org-A-only pipelines permission
    const resGlobalA = await apiRequest(bearerRequest, 'GET', timelineQuery, {
      token: tokenGlobalDealsOrgA,
      headers: allOrgsHeaders,
    })
    expect(resGlobalA.status(), 'global-deals + Org-A-pipelines user should receive 200').toBe(200)
    const bodyGlobalA = await readJsonSafe<DealTimelineResponse>(resGlobalA)
    expect(bodyGlobalA?.lanes.find((lane) => lane.key === stageAActive)?.stage?.pipelineName).toBe(pipelineAName)
    expect(bodyGlobalA?.lanes.find((lane) => lane.key === stageAEmpty)?.stage?.pipelineName).toBe(pipelineAName)
    expect(bodyGlobalA?.lanes.find((lane) => lane.key === stageBEmpty)).toBeUndefined()
    expect(bodyGlobalA?.lanes.find((lane) => lane.key === stageBActive)?.stage?.pipelineName).toBeUndefined()

    // 4. Negative control: user without customers.pipelines.view in any organization
    const resNone = await apiRequest(bearerRequest, 'GET', timelineQuery, { token: tokenNone, headers: allOrgsHeaders })
    expect(resNone.status(), 'no-pipelines user should still receive 200').toBe(200)
    const bodyNone = await readJsonSafe<DealTimelineResponse>(resNone)
    expect(bodyNone?.lanes.find((lane) => lane.key === stageAEmpty)).toBeUndefined()
    expect(bodyNone?.lanes.find((lane) => lane.key === stageBEmpty)).toBeUndefined()
    expect(bodyNone?.lanes.find((lane) => lane.key === stageAActive)?.stage?.pipelineName).toBeUndefined()
    expect(bodyNone?.lanes.find((lane) => lane.key === stageBActive)?.stage?.pipelineName).toBeUndefined()

    const pipelinesControlNone = await apiRequest(bearerRequest, 'GET', PIPELINES_PATH, { token: tokenNone, headers: allOrgsHeaders })
    expect(pipelinesControlNone.status(), 'pipelines route refuses user without customers.pipelines.view').toBe(403)
  } finally {
    await deleteScopedByQuery(bearerRequest, superToken, tenantId, orgA, DEALS_PATH, dealA)
    if (orgB) await deleteScopedByQuery(bearerRequest, superToken, tenantId, orgB, DEALS_PATH, dealB)
    await deleteScopedByBody(bearerRequest, superToken, tenantId, orgA, STAGES_PATH, stageAActive)
    await deleteScopedByBody(bearerRequest, superToken, tenantId, orgA, STAGES_PATH, stageAEmpty)
    await deleteScopedByBody(bearerRequest, superToken, tenantId, orgA, PIPELINES_PATH, pipelineA)
    if (orgB) {
      await deleteScopedByBody(bearerRequest, superToken, tenantId, orgB, STAGES_PATH, stageBActive)
      await deleteScopedByBody(bearerRequest, superToken, tenantId, orgB, STAGES_PATH, stageBEmpty)
      await deleteScopedByBody(bearerRequest, superToken, tenantId, orgB, PIPELINES_PATH, pipelineB)
    }
    await deleteUserIfExists(request, superToken, userOnlyOrgAId)
    await deleteUserIfExists(request, superToken, userOnlyOrgBId)
    await deleteUserIfExists(request, superToken, userGlobalDealsOrgAPipelinesId)
    await deleteUserIfExists(request, superToken, userNoPipelinesId)
    await deleteRoleIfExists(request, superToken, dealsRoleId)
    await deleteRoleIfExists(request, superToken, dealsGlobalRoleId)
    await deleteRoleIfExists(request, superToken, pipelinesOrgARoleId)
    await deleteRoleIfExists(request, superToken, pipelinesOrgBRoleId)
    await deleteRoleIfExists(request, superToken, globalUnrestrictedRoleId)
    await deleteOrganizationIfExists(request, superToken, orgB)
    await bearerRequest.dispose()
  }
})
