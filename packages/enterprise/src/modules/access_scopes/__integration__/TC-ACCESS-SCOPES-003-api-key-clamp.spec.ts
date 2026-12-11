import { expect, test } from '@playwright/test'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { AccessScopeFixtures, listIds, readErrorCode, scopedRequest } from './helpers/accessScopes'

/**
 * TC-ACCESS-SCOPES-003: a session API key is clamped to its owner's access scope.
 *
 * Spec: .ai/specs/enterprise/2026-11-20-enterprise-access-scopes.md (Phase 2 integration tests).
 * The key holds the owner's role, whose ACL reaches deals in the home company. Once the owner's
 * role assignment is limited to company A, the key loses the home company too.
 *
 * Session keys are minted for AI chat and never return their secret over HTTP, so the spec issues a
 * regular key for the owner's role and binds it to the owner (`session_user_id`), which is the exact
 * row shape `createSessionApiKey` writes.
 *
 * Requires OM_ENABLE_ENTERPRISE_MODULES=true and OM_ENABLE_ENTERPRISE_MODULES_ACCESS_SCOPES=true.
 */
test.describe('TC-ACCESS-SCOPES-003: API key clamp', () => {
  test('a session key cannot reach a company its owner lost', async ({ request, playwright, baseURL }) => {
    test.setTimeout(120_000)
    const fixtures = await AccessScopeFixtures.create(request)
    const api = await playwright.request.newContext({ baseURL })
    try {
      const home = fixtures.homeOrganizationId
      const companyA = await fixtures.organization('A')
      const dealHome = await fixtures.deal(home, 'home')
      const dealA = await fixtures.deal(companyA, 'A')
      const deals = [dealHome, dealA]

      const roleId = await fixtures.role('key-owner', ['customers.deals.view'], [home])
      const owner = await fixtures.user('key-owner', [roleId])
      const key = await fixtures.apiKey([roleId])
      expect(key.secret, 'API key creation returns the secret once').toBeTruthy()
      await withClient(async (client) => {
        const result = await client.query(
          'UPDATE api_keys SET session_user_id = $1 WHERE id = $2 AND tenant_id = $3',
          [owner.id, key.id, fixtures.tenantId],
        )
        expect(result.rowCount, 'the fixture key is bound to its owner').toBe(1)
      })

      const before = await listIds(api, '/api/customers/deals', null, deals, { apiKey: key.secret })
      expect(before.status).toBe(200)
      expect(before.ids, 'before the limit the key reads home deals').toEqual([dealHome])

      const assignmentId = await fixtures.assignmentId(owner.id, roleId)
      await fixtures.grant({
        subjectKind: 'role_assignment',
        subjectId: assignmentId,
        featurePatterns: ['customers.deals.*'],
        organizationIds: [companyA],
      })

      const ownerDeals = await listIds(api, '/api/customers/deals', owner.token, deals, { header: companyA })
      expect(ownerDeals.status).toBe(200)
      expect(ownerDeals.ids, 'the owner now reads deals in company A').toEqual([dealA])

      const clamped = await listIds(api, '/api/customers/deals', null, deals, { apiKey: key.secret })
      expect([200, 403], `clamped key list returned ${clamped.status}`).toContain(clamped.status)
      expect(clamped.ids, 'the key no longer reads home deals').not.toContain(dealHome)

      const explicitHome = await scopedRequest(api, 'GET', `/api/customers/deals?ids=${dealHome}`, null, {
        apiKey: key.secret,
        header: home,
      })
      expect(explicitHome.status(), 'the key cannot select the home company for deals').toBe(403)
      expect(await readErrorCode(explicitHome)).toBe('ORGANIZATION_OUTSIDE_SCOPE')
    } finally {
      await api.dispose()
      await fixtures.cleanup()
    }
  })
})
