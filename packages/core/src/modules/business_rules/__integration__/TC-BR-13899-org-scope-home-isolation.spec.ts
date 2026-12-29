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
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { buildBusinessRulePayload } from './helpers/businessRulesApi'

test.describe('TC-BR-13899: Business Rules API isolates home org A from role limited to org B', () => {
  test('never lists, modifies, or deletes org A rules when actor home is A and role is limited to B', async ({ request }) => {
    test.setTimeout(120_000)

    const superadminToken = await getAuthToken(request, 'superadmin')
    const adminToken = await withCredentialIsolatedRequest((login) => getAuthToken(login, 'admin'))
    const { tenantId } = getTokenContext(adminToken)
    const stamp = randomUUID().slice(0, 8)
    const cleanups: Array<() => Promise<void>> = []
    const orgCookie = (orgId: string) => ({ Cookie: `om_selected_org=${orgId}` })

    const createRule = async (orgId: string, suffix: string): Promise<string> => {
      const payload = buildBusinessRulePayload(`${stamp}_${suffix}`, {
        ruleId: `QA_BR_13899_${stamp}_${suffix}`,
        ruleName: `QA 13899 Rule ${suffix} ${stamp}`,
      })
      const response = await apiRequest(request, 'POST', '/api/business_rules/rules', {
        token: adminToken,
        headers: orgCookie(orgId),
        data: payload,
      })
      expect(response.status(), `POST business rule in ${suffix} should succeed`).toBe(201)
      const body = await readJsonSafe<{ id?: string }>(response)
      const ruleId = expectId(body?.id, `business rule id (${suffix})`)
      cleanups.push(async () => {
        await apiRequest(request, 'DELETE', `/api/business_rules/rules?id=${encodeURIComponent(ruleId)}`, {
          token: adminToken,
          headers: orgCookie(orgId),
        }).catch(() => undefined)
      })
      return ruleId
    }

    try {
      const orgA = await createOrganizationFixture(request, superadminToken, {
        tenantId,
        name: `QA BR 13899 Org A ${stamp}`,
      })
      cleanups.push(() => deleteOrganizationIfExists(request, superadminToken, orgA))

      const orgB = await createOrganizationFixture(request, superadminToken, {
        tenantId,
        name: `QA BR 13899 Org B ${stamp}`,
      })
      cleanups.push(() => deleteOrganizationIfExists(request, superadminToken, orgB))

      const ruleAId = await createRule(orgA, 'A')
      const ruleBId = await createRule(orgB, 'B')

      const roleId = await createRoleFixture(request, superadminToken, {
        tenantId,
        name: `qa-br-13899-orgb-${stamp}`,
      })
      cleanups.push(() => deleteRoleIfExists(request, superadminToken, roleId))
      await setRoleAclFeatures(request, superadminToken, {
        roleId,
        features: ['business_rules.view', 'business_rules.manage'],
        organizations: [orgB],
      })

      const email = `qa-br-13899-${stamp}@example.com`
      const password = `Qa1!${randomUUID()}`
      const userId = await createUserFixture(request, superadminToken, {
        email,
        password,
        organizationId: orgA,
        roles: [roleId],
      })
      cleanups.push(() => deleteUserIfExists(request, superadminToken, userId))

      const actorToken = await withCredentialIsolatedRequest((login) => getAuthToken(login, email, password))

      for (const [label, headers] of [
        ['with org B selected', orgCookie(orgB)],
        ['with no org cookie selected', undefined],
      ] as const) {
        const listRes = await apiRequest(request, 'GET', '/api/business_rules/rules?pageSize=100', {
          token: actorToken,
          headers,
        })
        expect(listRes.status(), `list rules ${label}`).toBe(200)
        const listBody = await readJsonSafe<{ items?: Array<{ id: string }> }>(listRes)
        const ids = (listBody?.items ?? []).map((item) => item.id)
        expect(ids, `should include org B rule (${label})`).toContain(ruleBId)
        expect(ids, `must never include home org A rule (${label})`).not.toContain(ruleAId)

        const putARes = await apiRequest(request, 'PUT', '/api/business_rules/rules', {
          token: actorToken,
          headers,
          data: { id: ruleAId, ruleName: 'Hijacked Org A Rule' },
        })
        if (headers) {
          expect(putARes.status(), `PUT org A rule must return 404 (${label})`).toBe(404)
        } else {
          expect([404, 409], `PUT org A rule must be denied (${label})`).toContain(putARes.status())
        }

        const delARes = await apiRequest(
          request,
          'DELETE',
          `/api/business_rules/rules?id=${encodeURIComponent(ruleAId)}`,
          { token: actorToken, headers },
        )
        if (headers) {
          expect(delARes.status(), `DELETE org A rule must return 404 (${label})`).toBe(404)
        } else {
          expect([404, 409], `DELETE org A rule must be denied (${label})`).toContain(delARes.status())
        }
      }

      // Selecting unauthorized home org A must be rejected (403 outsideScope or 422 selectionRejected).
      const rejectedRes = await apiRequest(request, 'GET', '/api/business_rules/rules', {
        token: actorToken,
        headers: orgCookie(orgA),
      })
      expect([403, 422], 'selecting unauthorized home org A must be rejected').toContain(rejectedRes.status())

      // Positive control: actor can update org B's rule.
      const putBRes = await apiRequest(request, 'PUT', '/api/business_rules/rules', {
        token: actorToken,
        headers: orgCookie(orgB),
        data: { id: ruleBId, ruleName: `Updated Org B Rule ${stamp}` },
      })
      expect(putBRes.status(), 'actor should update authorized org B rule').toBe(200)

      // Verify org A's rule survived intact.
      const verifyARes = await apiRequest(request, 'GET', `/api/business_rules/rules/${encodeURIComponent(ruleAId)}`, {
        token: adminToken,
        headers: orgCookie(orgA),
      })
      expect(verifyARes.status(), 'org A rule should still exist').toBe(200)
      const ruleABody = await readJsonSafe<{ ruleName?: string }>(verifyARes)
      expect(ruleABody?.ruleName).toBe(`QA 13899 Rule A ${stamp}`)
    } finally {
      for (const cleanup of cleanups.reverse()) {
        await cleanup()
      }
    }
  })
})
