import { expect, test } from '@playwright/test'
import { createProductFixture } from '@open-mercato/core/helpers/integration/catalogFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { PRODUCT_ENTITY, RelationshipTenant, type TenantUser } from '../helpers/relationshipTenant'

/**
 * TC-ACCESS-SCOPES-010: record assignments on fixture products.
 *
 * Spec: .ai/specs/enterprise/2026-11-20-enterprise-access-scopes.md (Phase 5 integration tests).
 * The test-only `access_scope_fixtures` module binds `catalog:catalog_product` to the assignments
 * team source (no owner column), so ownership lives in `access_scope_record_assignments`. Runs in
 * its own tenant because the product visibility policy is tenant-wide.
 *
 * Covers: assigning another user without `access_scopes.record_assignments.manage` (403), claiming
 * an unassigned record, displacing a colleague's ownership without the reassign feature (403), and
 * a revoked assignment that drops the record from an already warmed list. The fixture binding
 * declares no broad grant, so under Own only even the tenant administrator cannot read (and so
 * cannot revoke) the record; the assignee revokes it.
 *
 * Requires OM_ENABLE_TEST_ACCESS_SCOPES_FIXTURE=1 for `yarn generate`, the app and Playwright.
 */

const BUYER_FEATURES = ['catalog.products.view', 'catalog.products.manage']

type AssignmentResult = { id?: string; changed?: boolean; updatedAt?: string }

test.describe('TC-ACCESS-SCOPES-010: record assignments', () => {
  test('assignment rules, self-claim and a revoked assignment leaving a cached list', async ({ request }) => {
    test.setTimeout(150_000)
    const tenant = await RelationshipTenant.create(request, 'assignments')
    try {
      const alice = await tenant.user('alice', BUYER_FEATURES)
      const bob = await tenant.user('bob', BUYER_FEATURES)
      const products: string[] = []
      for (const label of ['unassigned', 'bob']) {
        const id = await createProductFixture(request, tenant.admin.token, {
          title: `QA assignment ${label} ${tenant.marker}`,
          sku: `QA-ASSIGN-${label.toUpperCase()}-${tenant.marker}`,
        })
        tenant.defer(async () => { await tenant.call('DELETE', `/api/catalog/products?id=${id}`, { id }) })
        products.push(id)
      }
      const [unassigned, bobProduct] = products

      const assign = async (actor: TenantUser | null, recordId: string, userId: string, relation: 'owner' | 'assignee') => {
        const response = await tenant.call('POST', '/api/access_scopes/record-assignments', {
          entityId: PRODUCT_ENTITY,
          recordId,
          userId,
          relation,
        }, actor?.token ?? tenant.admin.token)
        return { response, body: await readJsonSafe<AssignmentResult & { code?: string }>(response) }
      }

      const bobOwner = await assign(null, bobProduct, bob.id, 'owner')
      expect(bobOwner.response.status(), `the administrator assigns bob: ${JSON.stringify(bobOwner.body)}`).toBe(201)

      const assignOther = await assign(alice, unassigned, bob.id, 'assignee')
      expect(assignOther.response.status(), `assigning another user without manage: ${JSON.stringify(assignOther.body)}`).toBe(403)
      expect(assignOther.body?.code).toBe('ACCESS_SCOPE_ASSIGNMENT_DENIED')

      const displace = await assign(alice, bobProduct, alice.id, 'owner')
      expect(displace.response.status(), `taking over bob's product without reassign: ${JSON.stringify(displace.body)}`).toBe(403)
      expect(displace.body?.code).toBe('ACCESS_SCOPE_REASSIGN_DENIED')

      const claim = await assign(alice, unassigned, alice.id, 'owner')
      expect(claim.response.status(), `claiming an unassigned product: ${JSON.stringify(claim.body)}`).toBe(201)
      const claimId = String(claim.body?.id ?? '')
      expect(claimId).not.toBe('')
      const repeated = await assign(alice, unassigned, alice.id, 'owner')
      expect(repeated.response.status(), 'an identical live assignment is idempotent').toBe(200)
      expect(repeated.body?.changed).toBe(false)

      await tenant.setPolicy(PRODUCT_ENTITY, 'own')

      expect(await tenant.listIds('/api/catalog/products', alice.token, products), 'alice sees the claimed product').toEqual([unassigned])
      expect(await tenant.listIds('/api/catalog/products', alice.token, products), 'the warmed list repeats').toEqual([unassigned])
      expect(await tenant.listIds('/api/catalog/products', bob.token, products)).toEqual([bobProduct])
      expect(await tenant.listIds('/api/catalog/products', tenant.admin.token, products), 'the fixture binding declares no broad grant, so Own only applies to the administrator too')
        .toEqual([])

      const unreadable = await tenant.call(
        'GET',
        `/api/access_scopes/record-assignments?entityId=${PRODUCT_ENTITY}&recordId=${bobProduct}`,
        undefined,
        alice.token,
      )
      expect(unreadable.status(), 'assignments of an unreadable record do not reveal it').toBe(404)

      const adminRevoke = await tenant.call('DELETE', `/api/access_scopes/record-assignments?id=${claimId}`, { id: claimId })
      expect(adminRevoke.status(), 'without a declared broad grant the administrator cannot read, so cannot revoke, the record').toBe(404)
      const revoke = await tenant.call('DELETE', `/api/access_scopes/record-assignments?id=${claimId}`, { id: claimId }, alice.token)
      expect(revoke.status(), `alice gives up her assignment: ${await revoke.text()}`).toBe(200)

      expect(await tenant.listIds('/api/catalog/products', alice.token, products), 'the revoked record left the cached list').toEqual([])
      const revokedDetail = await tenant.listIds('/api/catalog/products', alice.token, [unassigned], { id: unassigned })
      expect(revokedDetail).toEqual([])
    } finally {
      await tenant.resetPolicy(PRODUCT_ENTITY)
      await tenant.cleanup()
    }
  })
})
