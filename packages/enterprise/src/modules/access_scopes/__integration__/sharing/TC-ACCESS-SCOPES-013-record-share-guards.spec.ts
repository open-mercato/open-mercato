import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest } from '@open-mercato/core/helpers/integration/api'
import { createPipelineFixture, createPipelineStageFixture } from '@open-mercato/core/helpers/integration/crmFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { readErrorCode } from '../helpers/accessScopes'
import { DEAL_ENTITY, RelationshipTenant } from '../helpers/relationshipTenant'
import { codeUnitSorted, postShare, recordShares, SELLER_FEATURES, share, SHARE_FEATURES } from '../helpers/recordShares'

/**
 * TC-ACCESS-SCOPES-013: who may share, what a share never widens, and ownership transfer.
 *
 * Spec: .ai/specs/enterprise/2026-11-20-enterprise-access-scopes.md (Phase 6 integration tests).
 * Each test runs in its own tenant because visibility policies are tenant-wide.
 *
 * Covers: anti-escalation (edit share without write 403 ACCESS_SCOPE_ESCALATION, non-owner without
 * manage 403 ACCESS_SCOPE_SHARE_DENIED, unsupported record type 400 ACCESS_SCOPE_SHARE_UNSUPPORTED);
 * a share never widens companies or restrictions (and the checker says why); an ownership transfer
 * drops manual shares unless `x-om-access-scope-keep-shares` is sent; the grantee directory
 * (`/record-shares/grantees`) answers sharers without the auth or staff list features, stays in the
 * caller tenant and organizations, and refuses callers without the share feature.
 */

const KEEP_SHARES_HEADER = 'x-om-access-scope-keep-shares'
const OWNER_FEATURES = [...SELLER_FEATURES, ...SHARE_FEATURES]
const GRANTEES_PATH = '/api/access_scopes/record-shares/grantees'

type GranteeItem = { id: string; label: string; description: string | null }

async function grantees(tenant: RelationshipTenant, token: string, query: Record<string, string>): Promise<{ status: number; items: GranteeItem[] }> {
  const response = await tenant.call('GET', `${GRANTEES_PATH}?${new URLSearchParams(query)}`, undefined, token)
  const body = await readJsonSafe<{ items?: GranteeItem[] }>(response)
  return { status: response.status(), items: body?.items ?? [] }
}

test.describe('TC-ACCESS-SCOPES-013: record share guards', () => {
  test('anti-escalation: edit share without write, non-owner without manage, unsupported record type', async ({ request }) => {
    test.setTimeout(120_000)
    const tenant = await RelationshipTenant.create(request, 'share-guards')
    try {
      const viewer = await tenant.user('viewer', ['customers.deals.view', ...SHARE_FEATURES])
      const alice = await tenant.user('alice', OWNER_FEATURES)
      const bob = await tenant.user('bob', OWNER_FEATURES)
      const viewerDeal = await tenant.deal('guard viewer owned', viewer.id)
      const aliceDeal = await tenant.deal('guard alice owned', alice.id)
      await tenant.setPolicy(DEAL_ENTITY, 'open', 'own')

      const escalation = await postShare(tenant, viewer.token, viewerDeal, 'user', bob.id, 'edit')
      expect(escalation.status(), `an owner without write shares for edit: ${await escalation.text()}`).toBe(403)
      expect(await readErrorCode(escalation)).toBe('ACCESS_SCOPE_ESCALATION')
      const readShare = await share(tenant, viewer.token, viewerDeal, 'user', bob.id, 'read')
      expect(readShare.changed, 'the same owner may still share for read').toBe(true)

      const denied = await postShare(tenant, bob.token, aliceDeal, 'user', viewer.id, 'read')
      expect(denied.status(), `a non-owner without manage shares a readable deal: ${await denied.text()}`).toBe(403)
      expect(await readErrorCode(denied)).toBe('ACCESS_SCOPE_SHARE_DENIED')
      expect(await recordShares(tenant, aliceDeal), 'nothing was stored').toEqual([])

      const managed = await share(tenant, tenant.admin.token, aliceDeal, 'user', viewer.id, 'read')
      expect(managed.changed, 'the record_shares.manage holder shares a deal it does not own').toBe(true)

      const unsupported = await postShare(tenant, alice.token, randomUUID(), 'user', bob.id, 'read', 'customers:customer_entity')
      expect(unsupported.status(), `sharing a record type without sharing: ${await unsupported.text()}`).toBe(400)
      expect(await readErrorCode(unsupported)).toBe('ACCESS_SCOPE_SHARE_UNSUPPORTED')
    } finally {
      await tenant.resetPolicy(DEAL_ENTITY)
      await tenant.cleanup()
    }
  })

  test('a share never widens companies or restrictions', async ({ request }) => {
    test.setTimeout(180_000)
    const tenant = await RelationshipTenant.create(request, 'share-limits')
    try {
      const admin = tenant.admin.token
      const otherOrganization = await tenant.organization('share other company')
      const pipelineA = await createPipelineFixture(request, admin, { name: `QA share pipeline A ${tenant.marker}` })
      tenant.defer(async () => { await tenant.call('DELETE', '/api/customers/pipelines', { id: pipelineA }) })
      const pipelineB = await createPipelineFixture(request, admin, { name: `QA share pipeline B ${tenant.marker}` })
      tenant.defer(async () => { await tenant.call('DELETE', '/api/customers/pipelines', { id: pipelineB }) })
      const stageA = await createPipelineStageFixture(request, admin, { pipelineId: pipelineA, label: 'Qualify', order: 0 })
      tenant.defer(async () => { await tenant.call('DELETE', '/api/customers/pipeline-stages', { id: stageA }) })
      const stageB = await createPipelineStageFixture(request, admin, { pipelineId: pipelineB, label: 'Qualify', order: 0 })
      tenant.defer(async () => { await tenant.call('DELETE', '/api/customers/pipeline-stages', { id: stageB }) })

      const rita = await tenant.roleUser('rita', SELLER_FEATURES)
      const grant = await tenant.call('POST', '/api/access_scopes/grants', {
        subjectKind: 'role',
        subjectId: rita.roleId,
        featurePatterns: null,
        organizationIds: null,
        restrictions: { sales_pipeline: [pipelineA] },
      })
      const grantBody = await readJsonSafe<{ id?: string }>(grant)
      expect(grant.status(), `POST /api/access_scopes/grants: ${JSON.stringify(grantBody)}`).toBe(201)
      tenant.defer(async () => { await tenant.call('DELETE', `/api/access_scopes/grants?id=${grantBody?.id}`) })

      const dealA = await tenant.deal('limits pipeline A', null, { pipelineId: pipelineA, pipelineStageId: stageA })
      const dealB = await tenant.deal('limits pipeline B', null, { pipelineId: pipelineB, pipelineStageId: stageB })
      const otherCompanyDeal = await tenant.deal('limits other company', null, {}, otherOrganization)
      const all = [dealA, dealB, otherCompanyDeal]
      await tenant.setPolicy(DEAL_ENTITY, 'own', 'own')

      for (const dealId of all) await share(tenant, admin, dealId, 'user', rita.id, 'edit')

      expect(await tenant.listIds('/api/customers/deals', rita.token, all), 'only the share inside the company and the restriction counts')
        .toEqual([dealA])
      expect((await tenant.call('GET', `/api/customers/deals/${dealB}`, undefined, rita.token)).status(), 'restricted pipeline').toBe(404)
      expect((await tenant.call('GET', `/api/customers/deals/${otherCompanyDeal}`, undefined, rita.token)).status(), 'other company').toBe(404)

      const checker = new URLSearchParams({
        userId: rita.id,
        feature: 'customers.deals.view',
        organizationId: otherOrganization,
        entityId: DEAL_ENTITY,
        recordId: otherCompanyDeal,
      })
      const report = await tenant.call('GET', `/api/access_scopes/effective-access?${checker}`)
      const reportBody = await readJsonSafe<{ decision?: string; layers?: { companies?: { status?: string } } }>(report)
      expect(report.status(), `GET effective-access: ${JSON.stringify(reportBody)}`).toBe(200)
      expect(reportBody?.decision, 'the checker denies the shared deal of another company').toBe('denied')
      expect(reportBody?.layers?.companies?.status, 'and names the company layer').toBe('denied')
    } finally {
      await tenant.resetPolicy(DEAL_ENTITY)
      await tenant.cleanup()
    }
  })

  test('an ownership transfer drops manual shares unless kept', async ({ request }) => {
    test.setTimeout(150_000)
    const tenant = await RelationshipTenant.create(request, 'share-transfer')
    try {
      const alice = await tenant.user('alice', OWNER_FEATURES)
      const bob = await tenant.user('bob', SELLER_FEATURES)
      const carol = await tenant.user('carol', SELLER_FEATURES)
      const droppedDeal = await tenant.deal('transfer drop', alice.id)
      const keptDeal = await tenant.deal('transfer keep', alice.id)
      const all = [droppedDeal, keptDeal]
      await tenant.setPolicy(DEAL_ENTITY, 'own', 'own')

      await share(tenant, alice.token, droppedDeal, 'user', bob.id)
      await share(tenant, alice.token, keptDeal, 'user', bob.id)
      expect(await tenant.listIds('/api/customers/deals', bob.token, all)).toEqual(codeUnitSorted(...all))

      const dropped = await tenant.call('PUT', '/api/customers/deals', { id: droppedDeal, ownerUserId: carol.id })
      expect(dropped.status(), `ownership transfer: ${await dropped.text()}`).toBe(200)
      const kept = await apiRequest(request, 'PUT', '/api/customers/deals', {
        token: tenant.admin.token,
        data: { id: keptDeal, ownerUserId: carol.id },
        headers: { [KEEP_SHARES_HEADER]: 'true' },
      })
      expect(kept.status(), `ownership transfer keeping shares: ${await kept.text()}`).toBe(200)

      await expect.poll(async () => (await recordShares(tenant, droppedDeal)).length, {
        message: 'the transfer drops the manual share',
      }).toBe(0)
      expect((await recordShares(tenant, keptDeal)).map((item) => item.granteeId), 'the keep-shares header keeps it').toEqual([bob.id])
      expect(await tenant.listIds('/api/customers/deals', bob.token, all), 'bob keeps only the deal whose share was kept').toEqual([keptDeal])
      expect(await tenant.listIds('/api/customers/deals', carol.token, all), 'the new owner sees both')
        .toEqual(codeUnitSorted(...all))
    } finally {
      await tenant.resetPolicy(DEAL_ENTITY)
      await tenant.cleanup()
    }
  })

  test('the grantee directory serves sharers inside their tenant and organizations only', async ({ request }) => {
    test.setTimeout(180_000)
    const tenant = await RelationshipTenant.create(request, 'share-directory')
    const foreign = await RelationshipTenant.create(request, 'share-directory-foreign')
    try {
      const otherOrganization = await tenant.organization('directory other company')
      const sharer = await tenant.user('sharer', OWNER_FEATURES)
      const colleague = await tenant.user('colleague', SELLER_FEATURES)
      const outsider = await tenant.user('outsider', ['customers.deals.view'])
      const remote = await tenant.user('remote', SELLER_FEATURES)
      const moved = await tenant.call('PUT', '/api/auth/users', { id: remote.id, organizationId: otherOrganization })
      expect(moved.status(), `PUT /api/auth/users (move to another company): ${await moved.text()}`).toBe(200)
      const foreignUser = await foreign.user('colleague', SELLER_FEATURES)
      const teamId = await tenant.create('/api/staff/teams', { name: `QA directory team ${tenant.marker}` })
      const foreignTeamId = await foreign.create('/api/staff/teams', { name: `QA directory team ${tenant.marker}` })
      const role = await tenant.roleUser('directory', SELLER_FEATURES)

      const forbidden = await grantees(tenant, outsider.token, { kind: 'user' })
      expect(forbidden.status, 'callers without record_shares.share are refused').toBe(403)
      const usersList = await tenant.call('GET', '/api/auth/users?pageSize=10', undefined, sharer.token)
      expect(usersList.status(), 'the sharer cannot read the auth users list').toBe(403)

      await expect.poll(async () => {
        const found = await grantees(tenant, sharer.token, { kind: 'user', search: `colleague-${tenant.marker}` })
        return found.items.map((item) => item.id)
      }, { message: 'the sharer finds a colleague by email', timeout: 30_000 }).toEqual([colleague.id])
      const colleagueItem = (await grantees(tenant, sharer.token, { kind: 'user', search: `colleague-${tenant.marker}` })).items[0]
      expect(codeUnitSorted(...Object.keys(colleagueItem)), 'minimal fields only')
        .toEqual(['description', 'id', 'label'])
      expect(colleagueItem.label).toBe(colleague.email)

      const browsed = (await grantees(tenant, sharer.token, { kind: 'user', pageSize: '100' })).items.map((item) => item.id)
      expect(browsed).toContain(colleague.id)
      expect(browsed, 'users of another tenant never appear').not.toContain(foreignUser.id)
      expect(browsed, 'users of a company the sharer cannot reach do not appear').not.toContain(remote.id)
      const foreignSearch = await grantees(tenant, sharer.token, { kind: 'user', search: `colleague-${foreign.marker}` })
      expect(foreignSearch.items, 'searching another tenant finds nothing').toEqual([])

      const byIds = await grantees(tenant, sharer.token, { kind: 'user', ids: [colleague.id, foreignUser.id].join(',') })
      expect(byIds.items.map((item) => item.id), 'ids resolve inside the caller tenant only').toEqual([colleague.id])

      const teams = (await grantees(tenant, sharer.token, { kind: 'team', search: `QA directory team ${tenant.marker}` })).items
      expect(teams.map((item) => item.id), 'teams of the caller tenant only').toEqual([teamId])
      expect((await grantees(tenant, sharer.token, { kind: 'team', ids: foreignTeamId })).items).toEqual([])

      const roles = (await grantees(tenant, sharer.token, { kind: 'role', search: `qa-access-scopes-directory-${tenant.marker}` })).items
      expect(roles).toEqual([{ id: role.roleId, label: `qa-access-scopes-directory-${tenant.marker}`, description: null }])
      expect((await grantees(tenant, sharer.token, { kind: 'role', ids: role.roleId })).items.map((item) => item.id)).toEqual([role.roleId])
    } finally {
      await foreign.cleanup()
      await tenant.cleanup()
    }
  })
})
