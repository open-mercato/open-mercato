import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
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

test.describe('TC-FORMS-13899: Forms staff routes isolate home org A from role limited to org B', () => {
  test('refuses to anonymize or read org A submissions while allowing org B submissions', async ({ request }) => {
    test.setTimeout(150_000)

    const superadminToken = await getAuthToken(request, 'superadmin')
    const adminToken = await withCredentialIsolatedRequest((login) => getAuthToken(login, 'admin'))
    const { tenantId } = getTokenContext(adminToken)
    const stamp = randomUUID().slice(0, 8)
    const cleanups: Array<() => Promise<void>> = []
    const orgCookie = (orgId: string) => ({ Cookie: `om_selected_org=${orgId}` })

    const createSubmissionInOrg = async (orgId: string, label: string) => {
      const headers = orgCookie(orgId)
      const key = uniqueFormKey(`qa_13899_${label.toLowerCase()}`)
      const formRes = await apiRequest(request, 'POST', '/api/forms', {
        token: adminToken,
        headers,
        data: { key, name: `QA Forms 13899 ${label} ${stamp}`, defaultLocale: 'en', supportedLocales: ['en'] },
      })
      expect(formRes.status(), `create form in org ${label}`).toBe(201)
      const formId = expectId((await readJsonSafe<{ id?: string }>(formRes))?.id, `form id (${label})`)
      cleanups.push(async () => {
        await apiRequest(request, 'DELETE', `/api/forms/${formId}`, { token: adminToken, headers }).catch(() => undefined)
      })

      const forkRes = await apiRequest(request, 'POST', `/api/forms/${formId}/versions/fork`, {
        token: adminToken,
        headers,
        data: {},
      })
      expect(forkRes.status(), `fork draft in org ${label}`).toBe(201)
      const versionId = expectId((await readJsonSafe<{ versionId?: string }>(forkRes))?.versionId, `version id (${label})`)

      const patchRes = await apiRequest(request, 'PATCH', `/api/forms/${formId}/versions/${versionId}`, {
        token: adminToken,
        headers,
        data: {
          schema: buildSensitiveFormSchema(),
          uiSchema: { full_name: { 'ui:widget': 'text' } },
          roles: ['admin', 'participant'],
        },
      })
      expect(patchRes.status(), `update draft in org ${label}`).toBe(200)

      const pubRes = await apiRequest(request, 'POST', `/api/forms/${formId}/versions/${versionId}/publish`, {
        token: adminToken,
        headers,
        data: { changelog: 'qa publish' },
      })
      expect(pubRes.status(), `publish version in org ${label}`).toBe(200)

      const distRes = await apiRequest(request, 'POST', `/api/forms/${formId}/distributions`, {
        token: adminToken,
        headers,
        data: { mode: 'open', defaultLocale: 'en' },
      })
      expect(distRes.status(), `create distribution in org ${label}`).toBe(201)
      const distributionId = expectId((await readJsonSafe<{ id?: string }>(distRes))?.id, `distribution id (${label})`)
      cleanups.push(async () => {
        await apiRequest(request, 'PATCH', `/api/forms/distributions/${distributionId}`, {
          token: adminToken,
          headers,
          data: { status: 'closed' },
        }).catch(() => undefined)
      })

      const distDetailRes = await apiRequest(request, 'GET', `/api/forms/distributions/${distributionId}`, {
        token: adminToken,
        headers,
      })
      expect(distDetailRes.status()).toBe(200)
      const publicSlug = expectId(
        (await readJsonSafe<{ publicSlug?: string }>(distDetailRes))?.publicSlug,
        `public slug (${label})`,
      )

      const started = await withCredentialIsolatedRequest((anonymous) =>
        startPublicSubmissionOrThrow(anonymous, { slug: publicSlug, clientIp: uniqueClientIp() }),
      )
      return { formId, submissionId: started.submissionId }
    }

    try {
      const orgA = await createOrganizationFixture(request, superadminToken, {
        tenantId,
        name: `QA Forms 13899 Org A ${stamp}`,
      })
      cleanups.push(() => deleteOrganizationIfExists(request, superadminToken, orgA))

      const orgB = await createOrganizationFixture(request, superadminToken, {
        tenantId,
        name: `QA Forms 13899 Org B ${stamp}`,
      })
      cleanups.push(() => deleteOrganizationIfExists(request, superadminToken, orgB))

      const runA = await createSubmissionInOrg(orgA, 'A')
      const runB = await createSubmissionInOrg(orgB, 'B')

      const roleId = await createRoleFixture(request, superadminToken, {
        tenantId,
        name: `qa-forms-13899-orgb-${stamp}`,
      })
      cleanups.push(() => deleteRoleIfExists(request, superadminToken, roleId))
      await setRoleAclFeatures(request, superadminToken, {
        roleId,
        features: ['forms.view', 'forms.submissions.anonymize'],
        organizations: [orgB],
      })

      const email = `qa-forms-13899-${stamp}@example.com`
      const password = `Qa1!${randomUUID()}`
      const userId = await createUserFixture(request, superadminToken, {
        email,
        password,
        organizationId: orgA,
        roles: [roleId],
      })
      cleanups.push(() => deleteUserIfExists(request, superadminToken, userId))

      const actorToken = await withCredentialIsolatedRequest((login) => getAuthToken(login, email, password))

      // Attack with org B selected and with no cookie: cannot anonymize or inspect org A's submission.
      for (const [label, headers] of [
        ['with org B selected', orgCookie(orgB)],
        ['with no org cookie selected', undefined],
      ] as const) {
        const anonymizeARes = await apiRequest(
          request,
          'POST',
          `/api/forms/submissions/${runA.submissionId}/anonymize`,
          { token: actorToken, headers, data: { confirm: 'DELETE' } },
        )
        if (headers) {
          expect(anonymizeARes.status(), `anonymize org A submission must return 404 (${label})`).toBe(404)
        } else {
          expect([404, 409], `anonymize org A submission must be denied (${label})`).toContain(anonymizeARes.status())
        }

        const detailARes = await apiRequest(request, 'GET', `/api/forms/submissions/${runA.submissionId}`, {
          token: actorToken,
          headers,
        })
        expect(detailARes.status(), `read org A submission must return 404 (${label})`).toBe(404)
      }

      // Selecting unauthorized home org A must be rejected (403 outsideScope or 422 selectionRejected).
      const rejectedRes = await apiRequest(
        request,
        'POST',
        `/api/forms/submissions/${runA.submissionId}/anonymize`,
        { token: actorToken, headers: orgCookie(orgA), data: { confirm: 'DELETE' } },
      )
      expect([403, 422], 'selecting unauthorized home org A must be rejected').toContain(rejectedRes.status())

      // Positive control: actor can anonymize org B's submission.
      const anonymizeBRes = await apiRequest(
        request,
        'POST',
        `/api/forms/submissions/${runB.submissionId}/anonymize`,
        { token: actorToken, headers: orgCookie(orgB), data: { confirm: 'DELETE' } },
      )
      expect(anonymizeBRes.status(), 'actor should anonymize authorized org B submission').toBe(200)

      // Verify org A's submission was never anonymized.
      const verifyARes = await apiRequest(request, 'GET', `/api/forms/submissions/${runA.submissionId}`, {
        token: adminToken,
        headers: orgCookie(orgA),
      })
      expect(verifyARes.status(), 'org A submission should remain intact').toBe(200)
      const detailA = await readJsonSafe<{ submission?: { anonymizedAt?: string | null } }>(verifyARes)
      expect(detailA?.submission?.anonymizedAt ?? null).toBeNull()
    } finally {
      for (const cleanup of cleanups.reverse()) {
        await cleanup()
      }
    }
  })
})
