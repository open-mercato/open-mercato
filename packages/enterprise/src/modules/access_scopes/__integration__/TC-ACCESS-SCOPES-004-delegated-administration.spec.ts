import { expect, test } from '@playwright/test'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { ALL_ORGANIZATIONS, AccessScopeFixtures, listIds, readErrorCode } from './helpers/accessScopes'

/**
 * TC-ACCESS-SCOPES-004: a delegated administrator limits a scope and cannot escalate.
 *
 * Spec: .ai/specs/enterprise/2026-11-20-enterprise-access-scopes.md (Phase 3 integration tests).
 * The scope administrator manages grants and reaches deals in the home company and company A only.
 * Limiting a coordinator's deals to company A takes effect immediately; granting company B, which
 * the administrator does not reach, is rejected with 403 ACCESS_SCOPE_ESCALATION.
 *
 * Requires OM_ENABLE_ENTERPRISE_MODULES=true and OM_ENABLE_ENTERPRISE_MODULES_ACCESS_SCOPES=true.
 */
test.describe('TC-ACCESS-SCOPES-004: delegated administration', () => {
  test('limits an assignment scope and rejects escalation', async ({ request, playwright, baseURL }) => {
    test.setTimeout(120_000)
    const fixtures = await AccessScopeFixtures.create(request)
    const api = await playwright.request.newContext({ baseURL })
    try {
      const home = fixtures.homeOrganizationId
      const companyA = await fixtures.organization('A')
      const companyB = await fixtures.organization('B')
      const dealHome = await fixtures.deal(home, 'home')
      const dealA = await fixtures.deal(companyA, 'A')
      const dealB = await fixtures.deal(companyB, 'B')
      const deals = [dealHome, dealA, dealB]

      const coordinatorRole = await fixtures.role('coordinator', ['customers.deals.view', 'customers.deals.manage'], null)
      const coordinator = await fixtures.user('coordinator', [coordinatorRole])
      const scopeAdminRole = await fixtures.role(
        'scope-admin',
        [
          'access_scopes.grants.view',
          'access_scopes.grants.manage',
          'auth.users.view',
          'auth.users.edit',
          'customers.deals.view',
          'customers.deals.manage',
        ],
        [home, companyA],
      )
      const scopeAdmin = await fixtures.user('scope-admin', [scopeAdminRole])

      const unlimited = await listIds(api, '/api/customers/deals', coordinator.token, deals, { cookie: ALL_ORGANIZATIONS })
      expect(unlimited.status).toBe(200)
      expect(unlimited.ids, 'the coordinator role reaches every company').toEqual([...deals].sort())

      const assignmentId = await fixtures.assignmentId(coordinator.id, coordinatorRole, scopeAdmin.token)

      const escalation = await fixtures.postGrant({
        subjectKind: 'role_assignment',
        subjectId: assignmentId,
        featurePatterns: ['customers.deals.*'],
        organizationIds: [companyA, companyB],
      }, scopeAdmin.token)
      expect(escalation.status(), 'granting a company the administrator does not reach').toBe(403)
      expect(await readErrorCode(escalation)).toBe('ACCESS_SCOPE_ESCALATION')

      const allCompanies = await fixtures.postGrant({
        subjectKind: 'role_assignment',
        subjectId: assignmentId,
        featurePatterns: ['customers.deals.*'],
        organizationIds: ['__all__'],
      }, scopeAdmin.token)
      expect(allCompanies.status(), 'granting all companies beyond the administrator reach').toBe(403)
      expect(await readErrorCode(allCompanies)).toBe('ACCESS_SCOPE_ESCALATION')

      const limited = await fixtures.postGrant({
        subjectKind: 'role_assignment',
        subjectId: assignmentId,
        featurePatterns: ['customers.deals.*'],
        organizationIds: [companyA],
      }, scopeAdmin.token)
      const limitedBody = await readJsonSafe(limited)
      expect(limited.status(), `limit within reach: ${JSON.stringify(limitedBody)}`).toBe(201)

      const after = await listIds(api, '/api/customers/deals', coordinator.token, deals, { cookie: ALL_ORGANIZATIONS })
      expect(after.status).toBe(200)
      expect(after.ids, 'the limit takes effect on the next request').toEqual([dealA])
    } finally {
      await api.dispose()
      await fixtures.cleanup()
    }
  })
})
