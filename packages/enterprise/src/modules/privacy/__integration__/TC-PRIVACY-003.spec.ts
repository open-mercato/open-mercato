import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createOrganizationFixture, createRoleFixture, createUserFixture,
  deleteOrganizationIfExists, deleteRoleIfExists, deleteUserIfExists, setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { createPersonFixture, deletePersonIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { createMultiOrgAdmin } from '@open-mercato/core/helpers/integration/scopedActorFixtures'
import { ALL_ORGANIZATIONS_COOKIE_VALUE } from '@open-mercato/core/modules/directory/constants'
import { readRequestCost } from '@open-mercato/core/helpers/integration/requestBudget'
import { cleanupRun } from '../../data_exit/__integration__/helpers/dataExit'

export const integrationMeta = {
  dependsOnModules: ['privacy', 'data_exit', 'customers', 'auth', 'directory'],
}

test.describe.configure({ timeout: 60_000 })

type PrivacyCase = { id: string; receipt: string; updatedAt: string }
type CaseInput = { organizationId?: string; subjectRef?: { kind: string; id: string; maskedLabel?: string } }

async function createCase(request: APIRequestContext, token: string, input: CaseInput = {}): Promise<PrivacyCase> {
  const response = await apiRequest(request, 'POST', '/api/privacy/requests', {
    token,
    headers: { 'Idempotency-Key': randomUUID() },
    data: { requestedRight: 'access_export', controllerReference: randomUUID(), ...input },
  })
  expect(response.status()).toBe(201)
  return await response.json() as PrivacyCase
}

async function clearCases(request: APIRequestContext, token: string, ids: string[]) {
  const runs = await withClient((client) => client.query<{ id: string }>(
    'select id from data_exit_runs where split_part(origin_key, $1, 2) = any($2)', [':', ids],
  ))
  for (const { id } of runs.rows) await cleanupRun(request, token, id)
  await withClient(async (client) => {
    await client.query('delete from privacy_request_events where request_id = any($1::uuid[])', [ids])
    await client.query('delete from privacy_request_actions where request_id = any($1::uuid[])', [ids])
    await client.query('delete from privacy_requests where id = any($1::uuid[])', [ids])
  })
}

test('TC-PRIVACY-003: one version permits one verification or closure', async ({ request }) => {
  const token = await getAuthToken(request, 'superadmin')
  const ids: string[] = []
  let personId: string | null = null

  try {
    const suffix = randomUUID()
    personId = await createPersonFixture(request, token, {
      firstName: 'Privacy', lastName: suffix, displayName: `Privacy ${suffix}`,
    })
    for (const action of ['verify', 'close'] as const) {
      const row = await createCase(request, token)
      ids.push(row.id)
      const data = action === 'verify'
        ? { subjectRef: { kind: 'customers:person', id: personId }, verificationMethod: 'controller_attestation' }
        : { disposition: 'rejected_unverified' }
      const contend = () => apiRequest(request, 'POST', `/api/privacy/requests/${row.id}/${action}`, {
        token, data, headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: row.updatedAt },
      })
      const settled = await Promise.all([contend(), contend()])
      expect(settled.map((response) => response.status()).sort()).toEqual([200, 409])
      const rowEvents = await withClient((client) => client.query<{ decision_code: string }>(
        'select decision_code from privacy_request_events where request_id = $1', [row.id],
      ))
      const expectedCode = action === 'verify' ? 'subject_verified' : 'request_closed'
      expect(rowEvents.rows.filter(({ decision_code }) => decision_code === expectedCode)).toHaveLength(1)
    }
  } finally {
    await clearCases(request, token, ids)
    await deletePersonIfExists(request, token, personId)
  }
})

test('TC-PRIVACY-003: verification and closure cannot commit across dispatch confirmation', async ({ request }) => {
  const token = await getAuthToken(request, 'superadmin')
  const ids: string[] = []
  let personId: string | null = null
  try {
    const suffix = randomUUID()
    personId = await createPersonFixture(request, token, {
      firstName: 'Privacy', lastName: suffix, displayName: `Privacy ${suffix}`,
    })
    for (const rival of ['verify', 'close'] as const) {
      const row = await createCase(request, token)
      ids.push(row.id)
      const endpoint = `/api/privacy/requests/${row.id}`
      const verify = { subjectRef: { kind: 'customers:person', id: personId }, verificationMethod: 'controller_attestation' }
      const verified = await apiRequest(request, 'POST', `${endpoint}/verify`, {
        token, data: verify, headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: row.updatedAt },
      })
      expect(verified.status()).toBe(200)
      const { updatedAt } = await verified.json() as { updatedAt: string }
      const headers = { [OPTIMISTIC_LOCK_HEADER_NAME]: updatedAt }
      const preview = await apiRequest(request, 'POST', `${endpoint}/actions/preview`, { token, data: { action: 'export' } })
      expect(preview.status()).toBe(200)
      const { planReference } = await preview.json() as { planReference: string }
      const review = await apiRequest(request, 'POST', `${endpoint}/actions/review`, {
        token, headers, data: { action: 'export', planReference },
      })
      expect(review.status()).toBe(200)
      const { reviewToken, phrase } = await review.json() as { reviewToken: string; phrase: string }
      const [confirmed, other] = await Promise.all([
        apiRequest(request, 'POST', `${endpoint}/actions/confirm`, {
          token, headers, data: { reviewToken, confirmation: phrase },
        }),
        apiRequest(request, 'POST', `${endpoint}/${rival}`, {
          token, headers, data: rival === 'verify' ? verify : { disposition: 'rejected_unverified' },
        }),
      ])
      expect([[202, 409], [409, 200]]).toContainEqual([confirmed.status(), other.status()])
      const admitted = await withClient((client) => client.query(
        'select id from privacy_request_actions where request_id = $1 and consumed_at is not null', [row.id],
      ))
      expect(admitted.rowCount).toBe(confirmed.status() === 202 ? 1 : 0)
    }
  } finally {
    await clearCases(request, token, ids)
    await deletePersonIfExists(request, token, personId)
  }
})

test('TC-PRIVACY-003: staff scope and scoped subject verification use PostgreSQL data', async ({ request }) => {
  const token = await getAuthToken(request, 'superadmin')
  const scope = getTokenScope(token)
  const ids: string[] = []
  const suffix = randomUUID()
  let roleId: string | null = null
  let userId: string | null = null
  let otherOrg: string | null = null
  let otherTenant: string | null = null
  let personId: string | null = null

  try {
    otherOrg = await createOrganizationFixture(request, token, { name: `Privacy ${suffix}`, tenantId: scope.tenantId })
    roleId = await createRoleFixture(request, token, { name: `qa_privacy_${suffix}`, tenantId: scope.tenantId })
    await setRoleAclFeatures(request, token, {
      roleId, features: ['privacy.requests.view', 'privacy.requests.review'], organizations: [scope.organizationId],
    })
    const email = `qa-privacy-${suffix}@example.com`
    const password = `${randomUUID()}Aa1!`
    userId = await createUserFixture(request, token, { email, password, organizationId: scope.organizationId, roles: [roleId] })
    const reviewer = await getAuthToken(request, email, password)
    const home = await createCase(request, token)
    ids.push(home.id)
    const foreign = await createCase(request, token, { organizationId: otherOrg })
    ids.push(foreign.id)
    const tenantResponse = await apiRequest(request, 'POST', '/api/directory/tenants', {
      token, data: { name: `Privacy ${suffix}` },
    })
    expect(tenantResponse.status()).toBe(201)
    otherTenant = (await tenantResponse.json() as { id: string }).id
    const crossTenant = await createCase(request, token)
    ids.push(crossTenant.id)
    await withClient((client) => client.query(
      'update privacy_requests set tenant_id = $1, organization_id = null where id = $2', [otherTenant, crossTenant.id],
    ))
    const callerLabel = 'full.email@example.com'
    personId = await createPersonFixture(request, token, {
      firstName: 'Privacy', lastName: suffix, displayName: `Privacy ${suffix}`,
    })
    const labeled = await createCase(request, token, {
      subjectRef: { kind: 'customers:person', id: personId, maskedLabel: callerLabel },
    })
    ids.push(labeled.id)

    const forbiddenIntake = await apiRequest(request, 'POST', '/api/privacy/requests', {
      token: reviewer, headers: { 'Idempotency-Key': randomUUID() }, data: { requestedRight: 'access_export', controllerReference: suffix },
    })
    expect(forbiddenIntake.status()).toBe(403)
    expect((await apiRequest(request, 'GET', `/api/privacy/requests/${home.id}`, { token: reviewer })).status()).toBe(200)
    expect((await apiRequest(request, 'GET', `/api/privacy/requests/${foreign.id}`, { token: reviewer })).status()).toBe(404)

    const verify = (row: PrivacyCase, kind: string, id: string, actorToken = reviewer) => apiRequest(
      request, 'POST', `/api/privacy/requests/${row.id}/verify`, {
        token: actorToken,
        headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: row.updatedAt },
        data: { subjectRef: { kind, id }, verificationMethod: 'controller_attestation' },
      },
    )
    expect((await apiRequest(request, 'GET', `/api/privacy/requests/${crossTenant.id}`, { token: reviewer })).status()).toBe(404)
    expect((await verify(crossTenant, 'customers:person', personId)).status()).toBe(404)
    expect((await verify(foreign, 'customers:person', personId)).status()).toBe(404)
    expect((await verify(foreign, 'customers:person', personId, token)).status()).toBe(422)
    expect((await verify(home, 'customers:person', randomUUID())).status()).toBe(422)
    expect((await verify(home, 'unknown:subject', personId)).status()).toBe(422)
    expect((await verify(home, 'customers:person', personId)).status()).toBe(200)

    const detail = await apiRequest(request, 'GET', `/api/privacy/requests/${labeled.id}`, { token: reviewer })
    expect(await readJsonSafe(detail)).toMatchObject({ candidateSubject: { maskedLabel: 'f***@example.com' } })
    const list = await apiRequest(request, 'GET', `/api/privacy/requests?receipt=${labeled.receipt}`, { token: reviewer })
    expect(await readJsonSafe(list)).toMatchObject({ items: [{ id: labeled.id, subjectLabel: 'f***@example.com' }] })
  } finally {
    await clearCases(request, token, ids)
    await deletePersonIfExists(request, token, personId)
    await deleteUserIfExists(request, token, userId)
    await deleteRoleIfExists(request, token, roleId)
    await deleteOrganizationIfExists(request, token, otherOrg)
    if (otherTenant) await apiRequest(request, 'DELETE', '/api/directory/tenants', { token, data: { id: otherTenant } })
  }
})


test('TC-PRIVACY-003: selected organization controls intake, list rows and counts through real RBAC', async ({ request, page }, testInfo) => {
  const token = await getAuthToken(request, 'superadmin')
  const actor = await createMultiOrgAdmin(request, {
    label: 'privacy-inbox-scope',
    features: ['privacy.requests.view', 'privacy.requests.intake', 'directory.organizations.view'],
  })
  const ids: string[] = []
  let forbiddenOrgId: string | null = null
  let foreignTenantId: string | null = null
  let foreignOrganizationId: string | null = null
  try {
    const selectedOrgId = actor.otherOrgId!
    const home = await createCase(request, token, { organizationId: actor.homeOrgId })
    ids.push(home.id)
    const created = await apiRequest(request, 'POST', '/api/privacy/requests', {
      token: actor.token,
      headers: { ...actor.selectedOrgHeaders, 'Idempotency-Key': randomUUID() },
      data: { requestedRight: 'access_export', controllerReference: randomUUID() },
    })
    expect(created.status()).toBe(201)
    const selected = await created.json() as PrivacyCase
    ids.push(selected.id)
    const stored = await withClient((client) => client.query<{ organization_id: string; tenant_id: string }>(
      'select organization_id, tenant_id from privacy_requests where id = $1', [selected.id],
    ))
    expect(stored.rows).toEqual([{ organization_id: selectedOrgId, tenant_id: actor.tenantId }])
    const list = (organizationId: string, receipt: string) => apiRequest(
      request, 'GET', `/api/privacy/requests?receipt=${receipt}&pageSize=1`, {
        token: actor.token, headers: { Cookie: `om_selected_org=${organizationId}` },
      },
    )
    const selectedList = await list(selectedOrgId, selected.receipt)
    expect(selectedList.status()).toBe(200)
    expect(await readJsonSafe(selectedList)).toMatchObject({ items: [{ id: selected.id }], total: 1, totalPages: 1 })
    await actor.openSession(page, { selectedOrgId, locale: 'en' })
    await page.goto('/backend/config/privacy/requests')
    await expect(page.getByText(selected.receipt, { exact: true })).toBeVisible()
    await expect(page.getByText(home.receipt, { exact: true })).toHaveCount(0)
    await page.getByTestId('privacy-record-request-btn').click()
    await page.getByTestId('privacy-intake-controller-ref').fill(randomUUID())
    const [intakeResponse] = await Promise.all([
      page.waitForResponse((response) => response.url().endsWith('/api/privacy/requests') && response.request().method() === 'POST'),
      page.getByTestId('privacy-intake-submit').click(),
    ])
    expect(intakeResponse.status()).toBe(201)
    const recorded = await intakeResponse.json() as PrivacyCase
    ids.push(recorded.id)
    await expect(page.getByText(recorded.receipt, { exact: true })).toBeVisible()
    const recordedScope = await withClient((client) => client.query<{ organization_id: string }>(
      'select organization_id from privacy_requests where id = $1', [recorded.id],
    ))
    expect(recordedScope.rows).toEqual([{ organization_id: selectedOrgId }])
    await page.screenshot({ path: testInfo.outputPath('privacy-selected-inbox.png'), fullPage: true })
    const homeOrganization = await apiRequest(request, 'GET', `/api/directory/organizations?view=options&tenantId=${actor.tenantId}&ids=${actor.homeOrgId}`, {
      token: actor.token,
    })
    expect(homeOrganization.status()).toBe(200)
    const homeOptions = await readJsonSafe<{ items: Array<{ id: string; name: string }> }>(homeOrganization)
    const homeName = homeOptions?.items.find((item) => item.id === actor.homeOrgId)?.name
    expect(homeName).toBeTruthy()
    const switcher = page.getByRole('button', { name: /^Organization:/ }).first()
    await switcher.click()
    await page.getByRole('button', { name: homeName!, exact: true }).click()
    await expect(switcher).toHaveAccessibleName(`Organization: ${homeName}`)
    await expect(page.getByText(home.receipt, { exact: true })).toBeVisible()
    await expect(page.getByText(selected.receipt, { exact: true })).toHaveCount(0)
    await expect(page.getByText(recorded.receipt, { exact: true })).toHaveCount(0)
    const cost = readRequestCost(selectedList)
    expect(cost).not.toBeNull()
    await testInfo.attach('privacy-list-request-cost', {
      body: JSON.stringify(cost), contentType: 'application/json',
    })
    expect(await readJsonSafe(await list(actor.homeOrgId, selected.receipt))).toMatchObject({ items: [], total: 0 })
    expect(await readJsonSafe(await list(actor.homeOrgId, home.receipt))).toMatchObject({ items: [{ id: home.id }], total: 1 })
    expect(await readJsonSafe(await list(selectedOrgId, home.receipt))).toMatchObject({ items: [], total: 0 })

    forbiddenOrgId = await createOrganizationFixture(request, token, {
      name: `Privacy forbidden ${randomUUID()}`, tenantId: actor.tenantId,
    })
    expect((await list(forbiddenOrgId, selected.receipt)).status()).toBe(403)
    const explicit = (organizationId: string) => apiRequest(
      request, 'GET', `/api/privacy/requests?organizationId=${organizationId}&receipt=${selected.receipt}`, {
        token: actor.token, headers: { Cookie: `om_selected_org=${actor.homeOrgId}` },
      },
    )
    expect(await readJsonSafe(await explicit(selectedOrgId))).toMatchObject({ items: [{ id: selected.id }], total: 1 })
    expect((await explicit(forbiddenOrgId)).status()).toBe(403)
    const forbiddenCase = await createCase(request, token, { organizationId: forbiddenOrgId })
    ids.push(forbiddenCase.id)
    expect(await readJsonSafe(await list(ALL_ORGANIZATIONS_COOKIE_VALUE, forbiddenCase.receipt))).toMatchObject({ items: [], total: 0 })
    const allOrganizations = await list(ALL_ORGANIZATIONS_COOKIE_VALUE, selected.receipt)
    expect(allOrganizations.status()).toBe(200)
    expect(await readJsonSafe(allOrganizations)).toMatchObject({ items: [{ id: selected.id }], total: 1 })
    expect(await readJsonSafe(await list(ALL_ORGANIZATIONS_COOKIE_VALUE, home.receipt))).toMatchObject({ items: [{ id: home.id }], total: 1 })
    await actor.openSession(page, { selectedOrgId: ALL_ORGANIZATIONS_COOKIE_VALUE, locale: 'en' })
    await page.goto('/backend/config/privacy/requests')
    await expect(page.getByText(home.receipt, { exact: true })).toBeVisible()
    await expect(page.getByText(selected.receipt, { exact: true })).toBeVisible()
    await expect(page.getByTestId('privacy-record-request-btn')).toHaveCount(0)
    const allOrganizationsCost = readRequestCost(allOrganizations)
    expect(allOrganizationsCost).not.toBeNull()
    await testInfo.attach('privacy-all-organizations-list-request-cost', {
      body: JSON.stringify(allOrganizationsCost), contentType: 'application/json',
    })
    for (const scopeInput of [{}, { tenantScopeWide: false }]) {
      const implicitTenantIntake = await apiRequest(request, 'POST', '/api/privacy/requests', {
        token,
        headers: { Cookie: `om_selected_org=${ALL_ORGANIZATIONS_COOKIE_VALUE}`, 'Idempotency-Key': randomUUID() },
        data: { requestedRight: 'access_export', controllerReference: randomUUID(), ...scopeInput },
      })
      if (implicitTenantIntake.status() === 201) {
        ids.push((await implicitTenantIntake.json() as PrivacyCase).id)
      }
      expect(implicitTenantIntake.status()).toBe(403)
      expect(await readJsonSafe(implicitTenantIntake)).toMatchObject({ code: 'scope_forbidden' })
    }
    for (const scopeInput of [{ organizationId: null }, { organizationId: null, tenantScopeWide: false }, { tenantScopeWide: true }]) {
      const explicitTenantIntake = await apiRequest(request, 'POST', '/api/privacy/requests', {
        token,
        headers: { Cookie: `om_selected_org=${ALL_ORGANIZATIONS_COOKIE_VALUE}`, 'Idempotency-Key': randomUUID() },
        data: { requestedRight: 'access_export', controllerReference: randomUUID(), ...scopeInput },
      })
      expect(explicitTenantIntake.status()).toBe(201)
      const tenantCase = await explicitTenantIntake.json() as PrivacyCase
      ids.push(tenantCase.id)
      const tenantCaseScope = await withClient((client) => client.query<{ organization_id: string | null; tenant_id: string }>(
        'select organization_id, tenant_id from privacy_requests where id = $1', [tenantCase.id],
      ))
      expect(tenantCaseScope.rows).toEqual([{ organization_id: null, tenant_id: actor.tenantId }])
      const unauthorizedTenantIntake = await apiRequest(request, 'POST', '/api/privacy/requests', {
        token: actor.token,
        headers: { Cookie: `om_selected_org=${ALL_ORGANIZATIONS_COOKIE_VALUE}`, 'Idempotency-Key': randomUUID() },
        data: { requestedRight: 'access_export', controllerReference: randomUUID(), ...scopeInput },
      })
      expect(unauthorizedTenantIntake.status()).toBe(403)
      expect(await readJsonSafe(unauthorizedTenantIntake)).toMatchObject({ code: 'scope_forbidden' })
    }
    const explicitOrganizationIntake = await apiRequest(request, 'POST', '/api/privacy/requests', {
      token: actor.token,
      headers: { Cookie: `om_selected_org=${ALL_ORGANIZATIONS_COOKIE_VALUE}`, 'Idempotency-Key': randomUUID() },
      data: { requestedRight: 'access_export', controllerReference: randomUUID(), organizationId: selectedOrgId },
    })
    expect(explicitOrganizationIntake.status()).toBe(201)
    const explicitOrganizationCase = await explicitOrganizationIntake.json() as PrivacyCase
    ids.push(explicitOrganizationCase.id)
    const explicitOrganizationScope = await withClient((client) => client.query<{ organization_id: string; tenant_id: string }>(
      'select organization_id, tenant_id from privacy_requests where id = $1', [explicitOrganizationCase.id],
    ))
    expect(explicitOrganizationScope.rows).toEqual([{ organization_id: selectedOrgId, tenant_id: actor.tenantId }])
    await page.screenshot({ path: testInfo.outputPath('privacy-all-organizations-no-intake.png'), fullPage: true })

    const deniedIntake = await apiRequest(request, 'POST', '/api/privacy/requests', {
      token: actor.token,
      headers: { Cookie: `om_selected_org=${forbiddenOrgId}`, 'Idempotency-Key': randomUUID() },
      data: { requestedRight: 'access_export', controllerReference: randomUUID() },
    })
    expect(deniedIntake.status()).toBe(403)

    const tenantResponse = await apiRequest(request, 'POST', '/api/directory/tenants', {
      token, data: { name: `Privacy foreign ${randomUUID()}` },
    })
    expect(tenantResponse.status()).toBe(201)
    foreignTenantId = (await tenantResponse.json() as { id: string }).id
    foreignOrganizationId = await createOrganizationFixture(request, token, {
      name: `Privacy foreign org ${randomUUID()}`, tenantId: foreignTenantId,
    })
    const crossTenantIntake = await apiRequest(request, 'POST', '/api/privacy/requests', {
      token: actor.token,
      headers: { ...actor.selectedOrgHeaders, 'Idempotency-Key': randomUUID() },
      data: { requestedRight: 'access_export', controllerReference: randomUUID(), organizationId: foreignOrganizationId },
    })
    expect(crossTenantIntake.status()).toBe(403)
    expect(await readJsonSafe(crossTenantIntake)).toMatchObject({ code: 'scope_forbidden' })
    const crossTenant = await createCase(request, token, { organizationId: actor.homeOrgId })
    ids.push(crossTenant.id)
    await withClient((client) => client.query(
      'update privacy_requests set tenant_id = $1, organization_id = null where id = $2',
      [foreignTenantId, crossTenant.id],
    ))
    expect(await readJsonSafe(await list(actor.homeOrgId, crossTenant.receipt))).toMatchObject({ items: [], total: 0 })
    expect(await readJsonSafe(await list(selectedOrgId, crossTenant.receipt))).toMatchObject({ items: [], total: 0 })
    expect(await readJsonSafe(await list(ALL_ORGANIZATIONS_COOKIE_VALUE, crossTenant.receipt))).toMatchObject({ items: [], total: 0 })
  } finally {
    await clearCases(request, token, ids)
    await deleteOrganizationIfExists(request, token, forbiddenOrgId)
    await deleteOrganizationIfExists(request, token, foreignOrganizationId)
    if (foreignTenantId) await apiRequest(request, 'DELETE', '/api/directory/tenants', { token, data: { id: foreignTenantId } })
    await actor.cleanup()
  }
})
