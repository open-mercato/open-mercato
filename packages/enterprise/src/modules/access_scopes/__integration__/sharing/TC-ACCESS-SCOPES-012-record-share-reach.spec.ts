import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest } from '@open-mercato/core/helpers/integration/api'
import { createCompanyFixture } from '@open-mercato/core/helpers/integration/crmFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { readErrorCode } from '../helpers/accessScopes'
import { DEAL_ENTITY, RelationshipTenant } from '../helpers/relationshipTenant'
import { codeUnitSorted, revoke, SELLER_FEATURES, share, SHARE_FEATURES } from '../helpers/recordShares'

/**
 * TC-ACCESS-SCOPES-012: what a record share opens.
 *
 * Spec: .ai/specs/enterprise/2026-11-20-enterprise-access-scopes.md (Phase 6 integration tests).
 * Deals are governed by the reference relationship binding (`sharing: true`). Every test runs in its
 * own tenant under Own only for read and write, so only the owner, the broad grant holders and the
 * share grantees reach a deal.
 *
 * Covers: a user share opens list, detail, search and export and revoking it closes them again
 * (also on a warmed list); an edit share allows the update but never the delete; team and role
 * grantees; a note on a shared deal becomes visible (parent inheritance); the Shared with me quick
 * filter; the grantee notification.
 */

const SEARCH_POLL_TIMEOUT_MS = 30_000
const NOTIFICATION_POLL_TIMEOUT_MS = 30_000
const SHARED_NOTIFICATION_TYPE = 'access_scopes.record_share.shared'
const OWNER_FEATURES = [...SELLER_FEATURES, ...SHARE_FEATURES]

async function searchDealIds(request: APIRequestContext, token: string, query: string): Promise<string[] | null> {
  const params = new URLSearchParams({ q: query, limit: '50', entityTypes: DEAL_ENTITY, strategies: 'tokens' })
  const response = await apiRequest(request, 'GET', `/api/search/search?${params}`, { token })
  if (response.status() !== 200) return null
  const body = await readJsonSafe<{ results?: Array<{ recordId?: string }> }>(response)
  return (body?.results ?? []).map((result) => String(result.recordId ?? '')).filter((id) => id.length > 0)
}

async function exportText(tenant: RelationshipTenant, token: string): Promise<string> {
  const response = await tenant.call('GET', '/api/customers/deals?format=json&exportScope=full', undefined, token)
  expect(response.status()).toBe(200)
  return response.text()
}

async function detailStatus(tenant: RelationshipTenant, token: string, dealId: string): Promise<number> {
  return (await tenant.call('GET', `/api/customers/deals/${dealId}`, undefined, token)).status()
}

async function restrictDeals(tenant: RelationshipTenant): Promise<void> {
  await tenant.setPolicy(DEAL_ENTITY, 'own', 'own')
}

test.describe('TC-ACCESS-SCOPES-012: record share reach', () => {
  test('a user share opens list, detail, search and export under Own only; revoking closes them', async ({ request }) => {
    test.setTimeout(180_000)
    const tenant = await RelationshipTenant.create(request, 'share-user')
    try {
      const alice = await tenant.user('alice', OWNER_FEATURES)
      const bob = await tenant.user('bob', SELLER_FEATURES)
      const word = `Qashare${tenant.marker}`
      const sharedDeal = await tenant.deal(`${word} shared`, alice.id)
      const privateDeal = await tenant.deal(`${word} private`, alice.id)
      const all = [sharedDeal, privateDeal]
      await restrictDeals(tenant)

      expect(await tenant.listIds('/api/customers/deals', bob.token, all), 'before sharing bob sees no alice deal').toEqual([])
      expect(await detailStatus(tenant, bob.token, sharedDeal)).toBe(404)

      const granted = await share(tenant, alice.token, sharedDeal, 'user', bob.id)
      expect(granted.effective, 'the share is effective under Own only').toBe(true)

      expect(await tenant.listIds('/api/customers/deals', bob.token, all), 'list shows the shared deal only').toEqual([sharedDeal])
      expect(await detailStatus(tenant, bob.token, sharedDeal), 'detail of the shared deal').toBe(200)
      expect(await detailStatus(tenant, bob.token, privateDeal)).toBe(404)
      const exported = await exportText(tenant, bob.token)
      expect(exported).toContain(sharedDeal)
      expect(exported).not.toContain(privateDeal)

      await expect.poll(async () => {
        const ids = await searchDealIds(request, tenant.admin.token, word)
        return ids !== null && all.every((id) => ids.includes(id))
      }, { message: 'administrator search indexes both deals', timeout: SEARCH_POLL_TIMEOUT_MS }).toBe(true)
      const searched = await searchDealIds(request, bob.token, word)
      expect(searched).not.toBeNull()
      expect(searched).toContain(sharedDeal)
      expect(searched).not.toContain(privateDeal)

      const readOnlyUpdate = await tenant.call('PUT', '/api/customers/deals', { id: sharedDeal, title: `${word} renamed` }, bob.token)
      expect(readOnlyUpdate.status(), `a read share does not allow updates: ${await readOnlyUpdate.text()}`).toBe(403)
      expect(await readErrorCode(readOnlyUpdate)).toBe('ACCESS_SCOPE_WRITE_DENIED')

      await revoke(tenant, alice.token, granted)

      expect(await tenant.listIds('/api/customers/deals', bob.token, all), 'revoking hides the deal from the warmed list').toEqual([])
      expect(await detailStatus(tenant, bob.token, sharedDeal)).toBe(404)
      expect(await exportText(tenant, bob.token)).not.toContain(sharedDeal)
      const searchedAfter = await searchDealIds(request, bob.token, word)
      expect(searchedAfter).not.toBeNull()
      expect(searchedAfter).not.toContain(sharedDeal)
    } finally {
      await tenant.resetPolicy(DEAL_ENTITY)
      await tenant.cleanup()
    }
  })

  test('an edit share allows the update and never the delete', async ({ request }) => {
    test.setTimeout(120_000)
    const tenant = await RelationshipTenant.create(request, 'share-edit')
    try {
      const alice = await tenant.user('alice', OWNER_FEATURES)
      const bob = await tenant.user('bob', SELLER_FEATURES)
      const deal = await tenant.deal('edit share', alice.id)
      await restrictDeals(tenant)

      await share(tenant, alice.token, deal, 'user', bob.id, 'edit')

      const update = await tenant.call('PUT', '/api/customers/deals', { id: deal, title: `QA shared edit ${tenant.marker}` }, bob.token)
      expect(update.status(), `an edit share allows the update: ${await update.text()}`).toBe(200)

      const removal = await tenant.call('DELETE', `/api/customers/deals?id=${deal}`, { id: deal }, bob.token)
      expect(removal.status(), `an edit share never allows the delete: ${await removal.text()}`).toBe(403)
      expect(await readErrorCode(removal)).toBe('ACCESS_SCOPE_WRITE_DENIED')
      expect(await detailStatus(tenant, alice.token, deal), 'the deal still exists').toBe(200)
      expect(await detailStatus(tenant, bob.token, deal)).toBe(200)
    } finally {
      await tenant.resetPolicy(DEAL_ENTITY)
      await tenant.cleanup()
    }
  })

  test('team and role grantees reach the shared deal; other users do not', async ({ request }) => {
    test.setTimeout(150_000)
    const tenant = await RelationshipTenant.create(request, 'share-groups')
    try {
      const alice = await tenant.user('alice', OWNER_FEATURES)
      const carol = await tenant.user('carol', SELLER_FEATURES)
      const erin = await tenant.user('erin', SELLER_FEATURES)
      const dave = await tenant.roleUser('dave', SELLER_FEATURES)
      const teamId = await tenant.create('/api/staff/teams', { name: `QA share team ${tenant.marker}` })
      await tenant.create('/api/staff/team-members', { teamId, userId: carol.id, displayName: `Carol ${tenant.marker}` })
      const teamDeal = await tenant.deal('team share', alice.id)
      const roleDeal = await tenant.deal('role share', alice.id)
      const all = [teamDeal, roleDeal]
      await restrictDeals(tenant)

      await share(tenant, alice.token, teamDeal, 'team', teamId)
      await share(tenant, alice.token, roleDeal, 'role', dave.roleId, 'edit')

      expect(await tenant.listIds('/api/customers/deals', carol.token, all), 'a team member reaches the team share').toEqual([teamDeal])
      expect(await tenant.listIds('/api/customers/deals', dave.token, all), 'a role holder reaches the role share').toEqual([roleDeal])
      expect(await tenant.listIds('/api/customers/deals', erin.token, all), 'a user outside both grantees').toEqual([])

      const roleUpdate = await tenant.call('PUT', '/api/customers/deals', { id: roleDeal, title: `QA role edit ${tenant.marker}` }, dave.token)
      expect(roleUpdate.status(), `an edit share to a role allows the update: ${await roleUpdate.text()}`).toBe(200)
      const teamUpdate = await tenant.call('PUT', '/api/customers/deals', { id: teamDeal, title: `QA team edit ${tenant.marker}` }, carol.token)
      expect(teamUpdate.status(), `a read share to a team does not: ${await teamUpdate.text()}`).toBe(403)
    } finally {
      await tenant.resetPolicy(DEAL_ENTITY)
      await tenant.cleanup()
    }
  })

  test('a note on a shared deal becomes visible, Shared with me lists the deal and the grantee is notified', async ({ request }) => {
    test.setTimeout(150_000)
    const tenant = await RelationshipTenant.create(request, 'share-inherit')
    try {
      const alice = await tenant.user('alice', OWNER_FEATURES)
      const bob = await tenant.user('bob', [...SELLER_FEATURES, 'access_scopes.record_shares.view'])
      const companyId = await createCompanyFixture(request, tenant.admin.token, `QA share company ${tenant.marker}`)
      tenant.defer(async () => { await tenant.call('DELETE', `/api/customers/companies?id=${companyId}`, { id: companyId }) })
      const sharedDeal = await tenant.deal('inherit shared', alice.id)
      const privateDeal = await tenant.deal('inherit private', alice.id)
      const bobDeal = await tenant.deal('inherit bob own', bob.id)
      const sharedNote = await tenant.create('/api/customers/comments', {
        entityId: companyId,
        dealId: sharedDeal,
        body: `QA shared note ${tenant.marker}`,
      })
      const privateNote = await tenant.create('/api/customers/comments', {
        entityId: companyId,
        dealId: privateDeal,
        body: `QA private note ${tenant.marker}`,
      })
      await restrictDeals(tenant)

      const notesOf = async (dealId: string): Promise<string[]> => {
        const response = await tenant.call('GET', `/api/customers/comments?dealId=${dealId}&pageSize=100`, undefined, bob.token)
        const body = await readJsonSafe<{ items?: Array<{ id?: string }> }>(response)
        expect(response.status(), `GET /api/customers/comments?dealId=${dealId}: ${JSON.stringify(body)}`).toBe(200)
        return (body?.items ?? []).map((item) => String(item.id ?? '')).filter((id) => id.length > 0)
      }

      expect(await notesOf(sharedDeal), 'before sharing the note is hidden with its deal').toEqual([])

      await share(tenant, alice.token, sharedDeal, 'user', bob.id)

      expect(await notesOf(sharedDeal), 'the note inherits the deal share').toEqual([sharedNote])
      expect(await notesOf(privateDeal), 'notes of an unshared deal stay hidden').not.toContain(privateNote)

      const all = [sharedDeal, privateDeal, bobDeal]
      expect(await tenant.listIds('/api/customers/deals', bob.token, all)).toEqual(codeUnitSorted(sharedDeal, bobDeal))
      expect(await tenant.listIds('/api/customers/deals', bob.token, all, { accessScopeView: 'shared' }), 'the Shared with me quick filter')
        .toEqual([sharedDeal])

      const mine = await tenant.call('GET', '/api/access_scopes/record-shares?sharedWithMe=true&pageSize=100', undefined, bob.token)
      const mineBody = await readJsonSafe<{ items?: Array<{ recordId?: string }> }>(mine)
      expect(mine.status(), `GET record-shares?sharedWithMe=true: ${JSON.stringify(mineBody)}`).toBe(200)
      expect((mineBody?.items ?? []).map((item) => item.recordId)).toEqual([sharedDeal])

      await expect.poll(async () => {
        const query = new URLSearchParams({ type: SHARED_NOTIFICATION_TYPE, sourceEntityId: sharedDeal, pageSize: '20' })
        const response = await tenant.call('GET', `/api/notifications?${query}`, undefined, bob.token)
        if (response.status() !== 200) return 0
        const body = await readJsonSafe<{ items?: Array<{ type?: string; sourceEntityId?: string }> }>(response)
        return (body?.items ?? []).filter((item) => item.type === SHARED_NOTIFICATION_TYPE && item.sourceEntityId === sharedDeal).length
      }, { message: 'the grantee receives the share notification', timeout: NOTIFICATION_POLL_TIMEOUT_MS }).toBe(1)
    } finally {
      await tenant.resetPolicy(DEAL_ENTITY)
      await tenant.cleanup()
    }
  })
})
