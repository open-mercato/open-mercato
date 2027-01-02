import { randomBytes, randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext, type APIResponse } from '@playwright/test'
import {
  apiRequest,
  getAuthToken,
  withCredentialIsolatedRequest,
} from '@open-mercato/core/helpers/integration/api'
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import {
  buildSensitiveFormSchema,
  startPublicSubmissionOrThrow,
  uniqueClientIp,
  uniqueFormKey,
} from '@open-mercato/core/helpers/integration/formsFixtures'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

const ALL_ORGS = '__all__'

async function apiRequestWithSelectedOrg(
  request: APIRequestContext,
  method: string,
  path: string,
  options: {
    token: string
    selectedOrgId: string
    data?: unknown
    headers?: Record<string, string>
  },
): Promise<APIResponse> {
  return apiRequest(request, method, path, {
    token: options.token,
    data: options.data,
    headers: {
      ...(options.headers ?? {}),
      Cookie: `om_selected_org=${options.selectedOrgId}`,
    },
  })
}

function getSetCookieHeaders(response: APIResponse): string[] {
  return response
    .headersArray()
    .filter((header) => header.name.toLowerCase() === 'set-cookie')
    .map((header) => header.value)
}

function hasExpiredSelectedOrgCookie(response: APIResponse): boolean {
  return getSetCookieHeaders(response).some(
    (value) => value.includes('om_selected_org=;') && value.includes('Max-Age=0'),
  )
}

async function seedFormFixtureInOrg(
  request: APIRequestContext,
  token: string,
  orgId: string,
  label: string,
  stamp: string,
  cleanups: Array<() => Promise<void>>,
) {
  const key = uniqueFormKey(`qa_org_scope_${label.toLowerCase()}`)
  const name = `QA Forms Scope ${label} ${stamp}`
  const formRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/forms', {
    token,
    selectedOrgId: orgId,
    data: { key, name, defaultLocale: 'en', supportedLocales: ['en'] },
  })
  expect(formRes.status(), `create form in org ${label}`).toBe(201)
  const formId = expectId((await readJsonSafe<{ id?: string }>(formRes))?.id, `form id (${label})`)
  cleanups.push(async () => {
    await apiRequestWithSelectedOrg(request, 'DELETE', `/api/forms/${formId}`, {
      token,
      selectedOrgId: orgId,
    }).catch(() => undefined)
  })

  const forkRes = await apiRequestWithSelectedOrg(request, 'POST', `/api/forms/${formId}/versions/fork`, {
    token,
    selectedOrgId: orgId,
    data: {},
  })
  expect(forkRes.status(), `fork draft in org ${label}`).toBe(201)
  const versionId = expectId(
    (await readJsonSafe<{ versionId?: string }>(forkRes))?.versionId,
    `version id (${label})`,
  )

  const patchVersionRes = await apiRequestWithSelectedOrg(
    request,
    'PATCH',
    `/api/forms/${formId}/versions/${versionId}`,
    {
      token,
      selectedOrgId: orgId,
      data: {
        schema: buildSensitiveFormSchema(),
        uiSchema: { full_name: { 'ui:widget': 'text' } },
        roles: ['admin', 'participant'],
      },
    },
  )
  expect(patchVersionRes.status(), `update draft in org ${label}`).toBe(200)

  const pubRes = await apiRequestWithSelectedOrg(
    request,
    'POST',
    `/api/forms/${formId}/versions/${versionId}/publish`,
    {
      token,
      selectedOrgId: orgId,
      data: { changelog: 'initial publish' },
    },
  )
  expect(pubRes.status(), `publish version in org ${label}`).toBe(200)

  const distRes = await apiRequestWithSelectedOrg(request, 'POST', `/api/forms/${formId}/distributions`, {
    token,
    selectedOrgId: orgId,
    data: { mode: 'open', defaultLocale: 'en', title: `Open Dist ${label} ${stamp}` },
  })
  expect(distRes.status(), `create open distribution in org ${label}`).toBe(201)
  const distributionId = expectId(
    (await readJsonSafe<{ id?: string }>(distRes))?.id,
    `distribution id (${label})`,
  )
  cleanups.push(async () => {
    await apiRequestWithSelectedOrg(request, 'PATCH', `/api/forms/distributions/${distributionId}`, {
      token,
      selectedOrgId: orgId,
      data: { status: 'closed' },
    }).catch(() => undefined)
  })

  const distDetailRes = await apiRequestWithSelectedOrg(
    request,
    'GET',
    `/api/forms/distributions/${distributionId}`,
    { token, selectedOrgId: orgId },
  )
  expect(distDetailRes.status()).toBe(200)
  const publicSlug = expectId(
    (await readJsonSafe<{ publicSlug?: string }>(distDetailRes))?.publicSlug,
    `public slug (${label})`,
  )

  const invRes = await apiRequestWithSelectedOrg(
    request,
    'POST',
    `/api/forms/distributions/${distributionId}/invitations`,
    {
      token,
      selectedOrgId: orgId,
      data: { recipients: [{ name: `Recipient ${label}`, ref: `ref-${label}-${stamp}` }] },
    },
  )
  expect(invRes.status(), `create invitation in org ${label}`).toBe(201)
  const invBody = await readJsonSafe<{ invitations?: Array<{ id?: string }> }>(invRes)
  const invitationId = expectId(invBody?.invitations?.[0]?.id, `invitation id (${label})`)

  const started = await withCredentialIsolatedRequest((anonymous) =>
    startPublicSubmissionOrThrow(anonymous, { slug: publicSlug, clientIp: uniqueClientIp() }),
  )

  return {
    formId,
    formName: name,
    versionId,
    distributionId,
    invitationId,
    submissionId: started.submissionId,
  }
}

test.describe('TC-FORMS-AUTHORIZED-ORG-SCOPE: fail-closed authorized org scope across forms admin API routes', () => {
  test('enforces authorized org scope, blocks cross-org access & forged body orgId, handles stale cookie, __all__, and empty scope', async ({
    request,
  }) => {
    test.setTimeout(180_000)

    const superadminToken = await getAuthToken(request, 'superadmin')
    const { tenantId } = getTokenContext(superadminToken)
    expectId(tenantId, 'superadmin tenantId')

    const stamp = randomUUID().slice(0, 8)
    const cleanups: Array<() => Promise<void>> = []

    const createScopedRole = async (label: string, features: string[], organizations: string[]) => {
      const roleId = await createRoleFixture(request, superadminToken, {
        tenantId,
        name: `qa-forms-scope-${label}-${stamp}`,
      })
      cleanups.push(() => deleteRoleIfExists(request, superadminToken, roleId))
      await setRoleAclFeatures(request, superadminToken, { roleId, features, organizations })
      return roleId
    }

    const createScopedUser = async (label: string, homeOrgId: string, roleIds: string[]) => {
      const email = `qa-forms-scope-${label}-${stamp}@example.com`
      const password = `Aa1!${randomBytes(12).toString('hex')}`
      const userId = await createUserFixture(request, superadminToken, {
        email,
        password,
        organizationId: homeOrgId,
        roles: roleIds,
      })
      cleanups.push(() => deleteUserIfExists(request, superadminToken, userId))
      const token = await withCredentialIsolatedRequest((login) => getAuthToken(login, email, password))
      return { userId, token }
    }

    try {
      const orgA = await createOrganizationFixture(request, superadminToken, {
        tenantId,
        name: `QA Forms Scope OrgA ${stamp}`,
      })
      cleanups.push(() => deleteOrganizationIfExists(request, superadminToken, orgA))

      const orgB = await createOrganizationFixture(request, superadminToken, {
        tenantId,
        name: `QA Forms Scope OrgB ${stamp}`,
      })
      cleanups.push(() => deleteOrganizationIfExists(request, superadminToken, orgB))

      const orgC = await createOrganizationFixture(request, superadminToken, {
        tenantId,
        name: `QA Forms Scope OrgC ${stamp}`,
      })
      cleanups.push(() => deleteOrganizationIfExists(request, superadminToken, orgC))

      const seedA = await seedFormFixtureInOrg(request, superadminToken, orgA, 'A', stamp, cleanups)
      const seedB = await seedFormFixtureInOrg(request, superadminToken, orgB, 'B', stamp, cleanups)

      const formsFeatures = [
        'forms.view',
        'forms.design',
        'forms.distribute',
        'forms.submissions.manage',
        'forms.submissions.export',
        'forms.submissions.anonymize',
      ]

      const roleOrgANonForms = await createScopedRole('orga-non-forms', ['customers.people.view'], [orgA])
      const roleOrgBForms = await createScopedRole('orgb-forms', formsFeatures, [orgB])
      const roleEmptyScope = await createScopedRole('empty-scope', formsFeatures, [])

      const userOrgBOnly = await createScopedUser('orgb-split', orgA, [roleOrgANonForms, roleOrgBForms])
      const userOrgBNoHomeRole = await createScopedUser('orgb-only', orgA, [roleOrgBForms])
      const userEmptyScope = await createScopedUser('empty', orgA, [roleEmptyScope])

      // 1. Authorized org B works across forms admin routes.
      const listBRes = await apiRequestWithSelectedOrg(request, 'GET', '/api/forms?pageSize=50', {
        token: userOrgBOnly.token,
        selectedOrgId: orgB,
      })
      expect(listBRes.status(), 'GET /api/forms in org B').toBe(200)
      const listBBody = await readJsonSafe<{ items?: Array<{ id?: string }> }>(listBRes)
      expect(listBBody?.items?.some((item) => item.id === seedB.formId)).toBe(true)
      expect(listBBody?.items?.some((item) => item.id === seedA.formId)).toBe(false)

      const detailBRes = await apiRequestWithSelectedOrg(request, 'GET', `/api/forms/${seedB.formId}`, {
        token: userOrgBOnly.token,
        selectedOrgId: orgB,
      })
      expect(detailBRes.status(), 'GET /api/forms/[id] in org B').toBe(200)

      const runCtxBRes = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `/api/forms/${seedB.formId}/run/context`,
        { token: userOrgBOnly.token, selectedOrgId: orgB },
      )
      expect(runCtxBRes.status(), 'GET /api/forms/[id]/run/context in org B').toBe(200)

      const distsBRes = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `/api/forms/${seedB.formId}/distributions`,
        { token: userOrgBOnly.token, selectedOrgId: orgB },
      )
      expect(distsBRes.status(), 'GET /api/forms/[id]/distributions in org B').toBe(200)

      const invsBRes = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `/api/forms/distributions/${seedB.distributionId}/invitations`,
        { token: userOrgBOnly.token, selectedOrgId: orgB },
      )
      expect(invsBRes.status(), 'GET invitations in org B').toBe(200)

      const subsBRes = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `/api/forms/${seedB.formId}/submissions`,
        { token: userOrgBOnly.token, selectedOrgId: orgB },
      )
      expect(subsBRes.status(), 'GET submissions in org B').toBe(200)

      const analyticsBRes = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `/api/forms/${seedB.formId}/analytics`,
        { token: userOrgBOnly.token, selectedOrgId: orgB },
      )
      expect(analyticsBRes.status(), 'GET analytics in org B').toBe(200)

      const createdFormBRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/forms', {
        token: userOrgBOnly.token,
        selectedOrgId: orgB,
        data: {
          key: uniqueFormKey('qa_user_b'),
          name: `User B Form ${stamp}`,
          defaultLocale: 'en',
          supportedLocales: ['en'],
        },
      })
      expect(createdFormBRes.status(), 'POST /api/forms in org B').toBe(201)
      const createdFormBId = expectId(
        (await readJsonSafe<{ id?: string }>(createdFormBRes))?.id,
        'user B created form id',
      )
      cleanups.push(async () => {
        await apiRequestWithSelectedOrg(request, 'DELETE', `/api/forms/${createdFormBId}`, {
          token: superadminToken,
          selectedOrgId: orgB,
        }).catch(() => undefined)
      })

      const patchFormBRes = await apiRequestWithSelectedOrg(request, 'PATCH', `/api/forms/${createdFormBId}`, {
        token: userOrgBOnly.token,
        selectedOrgId: orgB,
        data: { name: `User B Form Renamed ${stamp}` },
      })
      expect(patchFormBRes.status(), 'PATCH /api/forms/[id] in org B').toBe(200)

      const deleteFormBRes = await apiRequestWithSelectedOrg(request, 'DELETE', `/api/forms/${createdFormBId}`, {
        token: userOrgBOnly.token,
        selectedOrgId: orgB,
      })
      expect(deleteFormBRes.status(), 'DELETE /api/forms/[id] in org B').toBe(200)

      // 2. Cross-org isolation: userOrgBOnly (feature in org B, home org A) cannot access or mutate org A.
      const crossOrgTargets: Array<{ method: string; path: string; data?: unknown; allowedStatuses: number[] }> = [
        { method: 'GET', path: `/api/forms/${seedA.formId}`, allowedStatuses: [403, 404] },
        { method: 'PATCH', path: `/api/forms/${seedA.formId}`, data: { name: 'Tampered A' }, allowedStatuses: [403, 404] },
        { method: 'DELETE', path: `/api/forms/${seedA.formId}`, allowedStatuses: [403, 404] },
        { method: 'GET', path: `/api/forms/${seedA.formId}/versions/${seedA.versionId}`, allowedStatuses: [403, 404] },
        { method: 'POST', path: `/api/forms/${seedA.formId}/versions/fork`, data: {}, allowedStatuses: [403, 404] },
        { method: 'GET', path: `/api/forms/${seedA.formId}/distributions`, allowedStatuses: [403, 404] },
        {
          method: 'POST',
          path: `/api/forms/${seedA.formId}/distributions`,
          data: { mode: 'open', defaultLocale: 'en' },
          allowedStatuses: [403, 404],
        },
        { method: 'GET', path: `/api/forms/distributions/${seedA.distributionId}`, allowedStatuses: [403, 404] },
        {
          method: 'PATCH',
          path: `/api/forms/distributions/${seedA.distributionId}`,
          data: { status: 'paused' },
          allowedStatuses: [403, 404],
        },
        {
          method: 'GET',
          path: `/api/forms/distributions/${seedA.distributionId}/invitations`,
          allowedStatuses: [403, 404],
        },
        {
          method: 'POST',
          path: `/api/forms/distributions/${seedA.distributionId}/invitations`,
          data: { recipients: [{ name: 'Attacker' }] },
          allowedStatuses: [403, 404],
        },
        {
          method: 'DELETE',
          path: `/api/forms/distributions/${seedA.distributionId}/invitations/${seedA.invitationId}`,
          allowedStatuses: [403, 404],
        },
        { method: 'GET', path: `/api/forms/${seedA.formId}/run/context`, allowedStatuses: [403, 404] },
        { method: 'GET', path: `/api/forms/submissions/${seedA.submissionId}`, allowedStatuses: [403, 404] },
        {
          method: 'POST',
          path: `/api/forms/submissions/${seedA.submissionId}/anonymize`,
          data: { confirm: 'DELETE' },
          allowedStatuses: [403, 404],
        },
      ]

      for (const attempt of crossOrgTargets) {
        const res = await apiRequestWithSelectedOrg(request, attempt.method, attempt.path, {
          token: userOrgBOnly.token,
          selectedOrgId: orgB,
          data: attempt.data,
        })
        expect(
          attempt.allowedStatuses,
          `cross-org ${attempt.method} ${attempt.path} returned ${res.status()}`,
        ).toContain(res.status())
      }

      // Selecting unauthorized home org A or unrelated org C fails closed (403/422).
      for (const forbiddenOrgId of [orgA, orgC]) {
        const resList = await apiRequestWithSelectedOrg(request, 'GET', '/api/forms', {
          token: userOrgBOnly.token,
          selectedOrgId: forbiddenOrgId,
        })
        expect([403, 422]).toContain(resList.status())

        const resCreate = await apiRequestWithSelectedOrg(request, 'POST', '/api/forms', {
          token: userOrgBOnly.token,
          selectedOrgId: forbiddenOrgId,
          data: { key: uniqueFormKey('qa_forbidden'), name: 'Forbidden', defaultLocale: 'en', supportedLocales: ['en'] },
        })
        expect([403, 422]).toContain(resCreate.status())
      }

      // 3. Forged body organizationId targeting org A while scoped to org B is rejected with 403.
      const forgedBodyAttempts: Array<{ method: string; path: string; data: Record<string, unknown> }> = [
        {
          method: 'POST',
          path: '/api/forms',
          data: {
            key: uniqueFormKey('qa_forged'),
            name: 'Forged Org Form',
            defaultLocale: 'en',
            supportedLocales: ['en'],
            organizationId: orgA,
          },
        },
        {
          method: 'PATCH',
          path: `/api/forms/${seedB.formId}`,
          data: { name: 'Forged Patch', organizationId: orgA },
        },
        {
          method: 'POST',
          path: `/api/forms/${seedB.formId}/versions/fork`,
          data: { organizationId: orgA },
        },
        {
          method: 'POST',
          path: `/api/forms/${seedB.formId}/distributions`,
          data: { mode: 'open', defaultLocale: 'en', organizationId: orgA },
        },
        {
          method: 'PATCH',
          path: `/api/forms/distributions/${seedB.distributionId}`,
          data: { title: 'Forged Title', organizationId: orgA },
        },
        {
          method: 'POST',
          path: `/api/forms/distributions/${seedB.distributionId}/invitations`,
          data: { recipients: [{ name: 'Forged' }], organizationId: orgA },
        },
        {
          method: 'POST',
          path: `/api/forms/submissions/${seedB.submissionId}/anonymize`,
          data: { confirm: 'DELETE', organizationId: orgA },
        },
        {
          method: 'POST',
          path: `/api/forms/submissions/${seedB.submissionId}/reopen`,
          data: { organizationId: orgA },
        },
      ]

      for (const attempt of forgedBodyAttempts) {
        const res = await apiRequestWithSelectedOrg(request, attempt.method, attempt.path, {
          token: userOrgBOnly.token,
          selectedOrgId: orgB,
          data: attempt.data,
        })
        expect(res.status(), `forged body orgId on ${attempt.method} ${attempt.path} must return 403`).toBe(403)
      }

      // 4. Stale / rejected org cookie -> 422 organization_selection_invalid + cookie clear on GET only.
      const staleOrgId = randomUUID()
      const staleGetPaths = [
        '/api/forms',
        `/api/forms/${seedB.formId}`,
        `/api/forms/${seedB.formId}/distributions`,
        `/api/forms/${seedB.formId}/run/context`,
        `/api/forms/distributions/${seedB.distributionId}`,
        `/api/forms/distributions/${seedB.distributionId}/invitations`,
        `/api/forms/${seedB.formId}/submissions`,
        `/api/forms/${seedB.formId}/analytics`,
        `/api/forms/submissions/${seedB.submissionId}`,
      ]

      for (const getPath of staleGetPaths) {
        const res = await apiRequestWithSelectedOrg(request, 'GET', getPath, {
          token: superadminToken,
          selectedOrgId: staleOrgId,
        })
        expect(res.status(), `stale cookie GET ${getPath} must return 422`).toBe(422)
        expect((await readJsonSafe<{ code?: string }>(res))?.code).toBe('organization_selection_invalid')
        expect(hasExpiredSelectedOrgCookie(res), `stale cookie GET ${getPath} must clear om_selected_org`).toBe(true)
      }

      const staleWriteAttempts: Array<{ method: string; path: string; data?: unknown }> = [
        {
          method: 'POST',
          path: '/api/forms',
          data: { key: uniqueFormKey('qa_stale'), name: 'Stale', defaultLocale: 'en', supportedLocales: ['en'] },
        },
        { method: 'PATCH', path: `/api/forms/${seedB.formId}`, data: { name: 'Stale Patch' } },
        {
          method: 'POST',
          path: `/api/forms/${seedB.formId}/distributions`,
          data: { mode: 'open', defaultLocale: 'en' },
        },
        {
          method: 'POST',
          path: `/api/forms/submissions/${seedB.submissionId}/anonymize`,
          data: { confirm: 'DELETE' },
        },
      ]

      for (const writeAttempt of staleWriteAttempts) {
        const res = await apiRequestWithSelectedOrg(request, writeAttempt.method, writeAttempt.path, {
          token: superadminToken,
          selectedOrgId: staleOrgId,
          data: writeAttempt.data,
        })
        expect(res.status(), `stale cookie ${writeAttempt.method} ${writeAttempt.path} must return 422`).toBe(422)
        expect((await readJsonSafe<{ code?: string }>(res))?.code).toBe('organization_selection_invalid')
        expect(
          hasExpiredSelectedOrgCookie(res),
          `stale cookie ${writeAttempt.method} ${writeAttempt.path} must NOT clear om_selected_org`,
        ).toBe(false)
      }

      // 5. __all__ on single-org routes returns 400 organization_scope_required;
      //    __all__ on multi-org GET /api/forms is scoped strictly to authorized orgs.
      const allOrgsSingleAttempts: Array<{ method: string; path: string; data?: unknown }> = [
        {
          method: 'POST',
          path: '/api/forms',
          data: { key: uniqueFormKey('qa_all'), name: 'All Org Form', defaultLocale: 'en', supportedLocales: ['en'] },
        },
        { method: 'GET', path: `/api/forms/${seedB.formId}` },
        { method: 'PATCH', path: `/api/forms/${seedB.formId}`, data: { name: 'All Org Patch' } },
        { method: 'DELETE', path: `/api/forms/${seedB.formId}` },
        { method: 'GET', path: `/api/forms/${seedB.formId}/distributions` },
        { method: 'GET', path: `/api/forms/${seedB.formId}/run/context` },
        { method: 'GET', path: `/api/forms/distributions/${seedB.distributionId}` },
        { method: 'GET', path: `/api/forms/distributions/${seedB.distributionId}/invitations` },
        { method: 'GET', path: `/api/forms/${seedB.formId}/submissions` },
        { method: 'GET', path: `/api/forms/${seedB.formId}/analytics` },
        { method: 'GET', path: `/api/forms/submissions/${seedB.submissionId}` },
      ]

      for (const attempt of allOrgsSingleAttempts) {
        const res = await apiRequestWithSelectedOrg(request, attempt.method, attempt.path, {
          token: superadminToken,
          selectedOrgId: ALL_ORGS,
          data: attempt.data,
        })
        expect(res.status(), `__all__ ${attempt.method} ${attempt.path} must return 400`).toBe(400)
        expect((await readJsonSafe<{ code?: string }>(res))?.code).toBe('organization_scope_required')
      }

      // Split user holding non-forms role on org A fails closed (403) on __all__ GET /api/forms.
      const allOrgsSplitList = await apiRequestWithSelectedOrg(request, 'GET', '/api/forms?pageSize=50', {
        token: userOrgBOnly.token,
        selectedOrgId: ALL_ORGS,
      })
      expect(allOrgsSplitList.status()).toBe(403)

      // Restricted user with forms role strictly on org B sees ONLY org B under __all__.
      const allOrgsOrgBList = await apiRequestWithSelectedOrg(request, 'GET', '/api/forms?pageSize=50', {
        token: userOrgBNoHomeRole.token,
        selectedOrgId: ALL_ORGS,
      })
      expect(allOrgsOrgBList.status()).toBe(200)
      const allOrgsOrgBBody = await readJsonSafe<{ items?: Array<{ id?: string }> }>(allOrgsOrgBList)
      expect(allOrgsOrgBBody?.items?.some((item) => item.id === seedB.formId)).toBe(true)
      expect(allOrgsOrgBBody?.items?.some((item) => item.id === seedA.formId)).toBe(false)

      // 6. Empty org scope fails closed (403 on single-org routes; 403 or empty list on GET /api/forms).
      const emptyDetailRes = await apiRequest(request, 'GET', `/api/forms/${seedA.formId}`, {
        token: userEmptyScope.token,
      })
      expect(emptyDetailRes.status(), 'empty scope single-org GET must return 403').toBe(403)

      const emptyListRes = await apiRequest(request, 'GET', '/api/forms', {
        token: userEmptyScope.token,
      })
      expect([200, 403]).toContain(emptyListRes.status())
      if (emptyListRes.status() === 200) {
        const body = await readJsonSafe<{ items?: unknown[]; total?: number }>(emptyListRes)
        expect(body?.items).toEqual([])
        expect(body?.total).toBe(0)
      }

      // 7. Verify org A records remain completely untouched.
      const verifyFormA = await apiRequestWithSelectedOrg(request, 'GET', `/api/forms/${seedA.formId}`, {
        token: superadminToken,
        selectedOrgId: orgA,
      })
      expect(verifyFormA.status()).toBe(200)
      expect((await readJsonSafe<{ name?: string }>(verifyFormA))?.name).toBe(seedA.formName)

      const verifySubA = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `/api/forms/submissions/${seedA.submissionId}`,
        { token: superadminToken, selectedOrgId: orgA },
      )
      expect(verifySubA.status()).toBe(200)
      expect(
        (await readJsonSafe<{ submission?: { anonymizedAt?: string | null } }>(verifySubA))?.submission
          ?.anonymizedAt ?? null,
      ).toBeNull()
    } finally {
      for (const cleanup of cleanups.reverse()) {
        await cleanup()
      }
    }
  })
})
