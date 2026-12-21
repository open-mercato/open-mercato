import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest } from '@open-mercato/core/helpers/integration/api'
import { createPipelineFixture, createPipelineStageFixture } from '@open-mercato/core/helpers/integration/crmFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { readErrorCode } from '../helpers/accessScopes'
import { DEAL_ENTITY, RelationshipTenant, sortedIds } from '../helpers/relationshipTenant'

/**
 * TC-ACCESS-SCOPES-008: relationship rules on deals.
 *
 * Spec: .ai/specs/enterprise/2026-11-20-enterprise-access-scopes.md (Phase 5 integration tests).
 * The reference relationship binding governs `customers:customer_deal` by `owner_user_id`, with the
 * owner's staff teams as the team source and `customers.deals.view_all` / `.modify_all` as the
 * broad grants. Each test runs in its own tenant because visibility policies are tenant-wide.
 *
 * Covers: Own only (list, export, search, detail), Own + team, read open / write own, a broad
 * grant that keeps companies and restrictions, and an owner change without the reassign feature.
 */

const SEARCH_POLL_TIMEOUT_MS = 30_000
const SELLER_FEATURES = ['customers.deals.view', 'customers.deals.manage', 'search.view']

async function searchDealIds(request: APIRequestContext, token: string, query: string): Promise<string[] | null> {
  const params = new URLSearchParams({ q: query, limit: '50', entityTypes: DEAL_ENTITY, strategies: 'tokens' })
  const response = await apiRequest(request, 'GET', `/api/search/search?${params}`, { token })
  if (response.status() !== 200) return null
  const body = await readJsonSafe<{ results?: Array<{ recordId?: string }> }>(response)
  return (body?.results ?? []).map((result) => String(result.recordId ?? '')).filter((id) => id.length > 0)
}

async function updateDeal(tenant: RelationshipTenant, token: string, data: Record<string, unknown>) {
  return tenant.call('PUT', '/api/customers/deals', data, token)
}

test.describe('TC-ACCESS-SCOPES-008: relationship rules on deals', () => {
  test('Own only limits list, export, search and detail to own deals', async ({ request }) => {
    test.setTimeout(180_000)
    const tenant = await RelationshipTenant.create(request, 'own-only')
    try {
      const alice = await tenant.user('alice', SELLER_FEATURES)
      const bob = await tenant.user('bob', SELLER_FEATURES)
      const carol = await tenant.user('carol', SELLER_FEATURES)
      const word = `Qaown${tenant.marker}`
      const aliceDeal = await tenant.deal(`${word} alice`, alice.id)
      const bobDeal = await tenant.deal(`${word} bob`, bob.id)
      const unowned = await tenant.deal(`${word} unowned`, null)
      const all = [aliceDeal, bobDeal, unowned]

      expect(await tenant.listIds('/api/customers/deals', alice.token, all), 'without a policy every deal is visible')
        .toEqual(sortedIds(...all))

      await tenant.setPolicy(DEAL_ENTITY, 'own')

      expect(await tenant.listIds('/api/customers/deals', alice.token, all), 'list shows own deals only').toEqual([aliceDeal])
      expect(await tenant.listIds('/api/customers/deals', bob.token, all)).toEqual([bobDeal])
      expect(await tenant.listIds('/api/customers/deals', tenant.admin.token, all), 'the broad grant holder sees all')
        .toEqual(sortedIds(...all))

      const exported = await tenant.call('GET', '/api/customers/deals?format=json&exportScope=full', undefined, alice.token)
      expect(exported.status()).toBe(200)
      const exportText = await exported.text()
      expect(exportText).toContain(aliceDeal)
      expect(exportText).not.toContain(bobDeal)
      expect(exportText).not.toContain(unowned)

      const activeDeals = async (token: string): Promise<number | null> => {
        const response = await tenant.call('GET', '/api/customers/deals/summary?range=6m', undefined, token)
        expect(response.status(), 'GET deals summary').toBe(200)
        const body = await readJsonSafe<{ activeDeals?: { value?: number } }>(response)
        return body?.activeDeals?.value ?? null
      }
      expect(await activeDeals(alice.token), 'KPI summary counts own deals only').toBe(1)
      expect(await activeDeals(carol.token), 'KPI summary counts nothing for a user without deals').toBe(0)
      expect(await activeDeals(tenant.admin.token), 'the broad grant holder counts every deal').toBeGreaterThanOrEqual(all.length)

      expect((await tenant.call('GET', `/api/customers/deals/${bobDeal}`, undefined, alice.token)).status(), 'detail of a colleague deal')
        .toBe(404)
      expect((await tenant.call('GET', `/api/customers/deals/${aliceDeal}`, undefined, alice.token)).status()).toBe(200)

      await expect.poll(async () => {
        const ids = await searchDealIds(request, tenant.admin.token, word)
        return ids !== null && all.every((id) => ids.includes(id))
      }, { message: 'administrator search indexes the three deals', timeout: SEARCH_POLL_TIMEOUT_MS }).toBe(true)
      const searched = await searchDealIds(request, alice.token, word)
      expect(searched).not.toBeNull()
      expect(searched).toContain(aliceDeal)
      expect(searched).not.toContain(bobDeal)
      expect(searched).not.toContain(unowned)
    } finally {
      await tenant.resetPolicy(DEAL_ENTITY)
      await tenant.cleanup()
    }
  })

  test('Own + team adds deals owned by members of the same staff team', async ({ request }) => {
    test.setTimeout(120_000)
    const tenant = await RelationshipTenant.create(request, 'own-team')
    try {
      const alice = await tenant.user('alice', SELLER_FEATURES)
      const carol = await tenant.user('carol', SELLER_FEATURES)
      const bob = await tenant.user('bob', SELLER_FEATURES)
      const teamId = await tenant.create('/api/staff/teams', { name: `QA relationship team ${tenant.marker}` })
      await tenant.create('/api/staff/team-members', { teamId, userId: alice.id, displayName: `Alice ${tenant.marker}` })
      await tenant.create('/api/staff/team-members', { teamId, userId: carol.id, displayName: `Carol ${tenant.marker}` })
      const aliceDeal = await tenant.deal('team alice', alice.id)
      const carolDeal = await tenant.deal('team carol', carol.id)
      const bobDeal = await tenant.deal('team bob', bob.id)
      const all = [aliceDeal, carolDeal, bobDeal]

      await tenant.setPolicy(DEAL_ENTITY, 'own')
      expect(await tenant.listIds('/api/customers/deals', alice.token, all), 'Own only ignores the team').toEqual([aliceDeal])

      await tenant.setPolicy(DEAL_ENTITY, 'own_team')
      expect(await tenant.listIds('/api/customers/deals', alice.token, all), 'Own + team adds the teammate deal')
        .toEqual(sortedIds(aliceDeal, carolDeal))
      expect(await tenant.listIds('/api/customers/deals', bob.token, all), 'a user outside the team sees own deals only')
        .toEqual([bobDeal])
      expect(await tenant.listIds('/api/customers/deals', alice.token, all, { accessScopeView: 'team' }), 'the My team quick filter')
        .toEqual(sortedIds(aliceDeal, carolDeal))
      expect(await tenant.listIds('/api/customers/deals', alice.token, all, { accessScopeView: 'mine' }), 'the Mine quick filter')
        .toEqual([aliceDeal])
    } finally {
      await tenant.resetPolicy(DEAL_ENTITY)
      await tenant.cleanup()
    }
  })

  test('read open / write own lets users read colleague deals but change only their own', async ({ request }) => {
    test.setTimeout(120_000)
    const tenant = await RelationshipTenant.create(request, 'write-own')
    try {
      const alice = await tenant.user('alice', SELLER_FEATURES)
      const bob = await tenant.user('bob', SELLER_FEATURES)
      const aliceDeal = await tenant.deal('write alice', alice.id)
      const bobDeal = await tenant.deal('write bob', bob.id)

      await tenant.setPolicy(DEAL_ENTITY, 'open', 'own')

      expect(await tenant.listIds('/api/customers/deals', alice.token, [aliceDeal, bobDeal]), 'reading stays open')
        .toEqual(sortedIds(aliceDeal, bobDeal))
      expect((await tenant.call('GET', `/api/customers/deals/${bobDeal}`, undefined, alice.token)).status()).toBe(200)

      const colleagueWrite = await updateDeal(tenant, alice.token, { id: bobDeal, title: `QA relationship write denied ${tenant.marker}` })
      expect(colleagueWrite.status(), `updating a colleague deal: ${await colleagueWrite.text()}`).toBe(403)
      expect(await readErrorCode(colleagueWrite)).toBe('ACCESS_SCOPE_WRITE_DENIED')

      const ownWrite = await updateDeal(tenant, alice.token, { id: aliceDeal, title: `QA relationship write own ${tenant.marker}` })
      expect(ownWrite.status(), `updating an own deal: ${await ownWrite.text()}`).toBe(200)
    } finally {
      await tenant.resetPolicy(DEAL_ENTITY)
      await tenant.cleanup()
    }
  })

  test('a broad grant lifts the relationship rule but keeps companies and restrictions', async ({ request }) => {
    test.setTimeout(150_000)
    const tenant = await RelationshipTenant.create(request, 'broad-grant')
    try {
      const admin = tenant.admin.token
      const otherOrganization = await tenant.organization('other company')
      const pipelineA = await createPipelineFixture(request, admin, { name: `QA relationship pipeline A ${tenant.marker}` })
      tenant.defer(async () => { await tenant.call('DELETE', '/api/customers/pipelines', { id: pipelineA }) })
      const pipelineB = await createPipelineFixture(request, admin, { name: `QA relationship pipeline B ${tenant.marker}` })
      tenant.defer(async () => { await tenant.call('DELETE', '/api/customers/pipelines', { id: pipelineB }) })
      const stageA = await createPipelineStageFixture(request, admin, { pipelineId: pipelineA, label: 'Qualify', order: 0 })
      tenant.defer(async () => { await tenant.call('DELETE', '/api/customers/pipeline-stages', { id: stageA }) })
      const stageB = await createPipelineStageFixture(request, admin, { pipelineId: pipelineB, label: 'Qualify', order: 0 })
      tenant.defer(async () => { await tenant.call('DELETE', '/api/customers/pipeline-stages', { id: stageB }) })

      const bob = await tenant.user('bob', SELLER_FEATURES)
      const manager = await tenant.roleUser('manager', [
        ...SELLER_FEATURES,
        'customers.deals.view_all',
        'customers.deals.modify_all',
      ])
      const bobDealA = await tenant.deal('broad bob A', bob.id, { pipelineId: pipelineA, pipelineStageId: stageA })
      const bobDealB = await tenant.deal('broad bob B', bob.id, { pipelineId: pipelineB, pipelineStageId: stageB })
      const otherCompanyDeal = await tenant.deal('broad other company', bob.id, {}, otherOrganization)
      const all = [bobDealA, bobDealB, otherCompanyDeal]

      await tenant.setPolicy(DEAL_ENTITY, 'own')
      expect(await tenant.listIds('/api/customers/deals', bob.token, all), 'bob sees his deals in his own company only')
        .toEqual(sortedIds(bobDealA, bobDealB))
      expect(await tenant.listIds('/api/customers/deals', manager.token, all), 'the broad grant lifts Own only, not the companies')
        .toEqual(sortedIds(bobDealA, bobDealB))
      expect((await tenant.call('GET', `/api/customers/deals/${otherCompanyDeal}`, undefined, manager.token)).status(),
        'a deal of a company outside the user companies').toBe(404)
      const broadWrite = await updateDeal(tenant, manager.token, { id: bobDealA, title: `QA relationship broad write ${tenant.marker}` })
      expect(broadWrite.status(), `the write broad grant changes a colleague deal: ${await broadWrite.text()}`).toBe(200)

      const grant = await tenant.call('POST', '/api/access_scopes/grants', {
        subjectKind: 'role',
        subjectId: manager.roleId,
        featurePatterns: null,
        organizationIds: null,
        restrictions: { sales_pipeline: [pipelineA] },
      })
      const grantBody = await readJsonSafe<{ id?: string }>(grant)
      expect(grant.status(), `POST /api/access_scopes/grants: ${JSON.stringify(grantBody)}`).toBe(201)
      tenant.defer(async () => { await tenant.call('DELETE', `/api/access_scopes/grants?id=${grantBody?.id}`) })

      expect(await tenant.listIds('/api/customers/deals', manager.token, all), 'the broad grant keeps the pipeline restriction')
        .toEqual([bobDealA])
      expect((await tenant.call('GET', `/api/customers/deals/${bobDealB}`, undefined, manager.token)).status()).toBe(404)
    } finally {
      await tenant.resetPolicy(DEAL_ENTITY)
      await tenant.cleanup()
    }
  })

  test('changing a deal owner without the reassign feature is rejected', async ({ request }) => {
    test.setTimeout(120_000)
    const tenant = await RelationshipTenant.create(request, 'reassign')
    try {
      const alice = await tenant.user('alice', SELLER_FEATURES)
      const bob = await tenant.user('bob', SELLER_FEATURES)
      const aliceDeal = await tenant.deal('reassign alice', alice.id)

      await tenant.setPolicy(DEAL_ENTITY, 'own')

      const handOver = await updateDeal(tenant, alice.token, { id: aliceDeal, ownerUserId: bob.id })
      expect(handOver.status(), `handing an own deal to a colleague: ${await handOver.text()}`).toBe(403)
      expect(await readErrorCode(handOver)).toBe('ACCESS_SCOPE_REASSIGN_DENIED')
      expect(await tenant.listIds('/api/customers/deals', alice.token, [aliceDeal]), 'the deal stays with alice').toEqual([aliceDeal])

      const ownCreate = await tenant.call('POST', '/api/customers/deals', {
        title: `QA relationship created for bob ${tenant.marker}`,
        ownerUserId: bob.id,
      }, alice.token)
      expect(ownCreate.status(), `creating a deal owned by a colleague: ${await ownCreate.text()}`).toBe(403)
      expect(await readErrorCode(ownCreate)).toBe('ACCESS_SCOPE_REASSIGN_DENIED')

      const adminHandOver = await updateDeal(tenant, tenant.admin.token, { id: aliceDeal, ownerUserId: bob.id })
      expect(adminHandOver.status(), `the reassign holder moves the deal: ${await adminHandOver.text()}`).toBe(200)
      expect(await tenant.listIds('/api/customers/deals', alice.token, [aliceDeal]), 'the reassigned deal left alice').toEqual([])
      expect(await tenant.listIds('/api/customers/deals', bob.token, [aliceDeal])).toEqual([aliceDeal])
    } finally {
      await tenant.resetPolicy(DEAL_ENTITY)
      await tenant.cleanup()
    }
  })
})
