import { expect, test } from '@playwright/test'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { seedVerifiedDomainProofs } from '../../../sso/__integration__/helpers/ssoFixtures'
import { readErrorCode } from '../helpers/accessScopes'
import { DEAL_ENTITY, DEFAULT_REPORTING_CAPS, RelationshipTenant, sortedIds } from '../helpers/relationshipTenant'

/**
 * TC-ACCESS-SCOPES-009: reporting hierarchy.
 *
 * Spec: .ai/specs/enterprise/2026-11-20-enterprise-access-scopes.md (Phase 5 integration tests).
 * Deals use `hierarchy: true`, so "Own + subordinates" admits deals owned by users below the caller
 * in the reporting closure, within the tenant depth cap. Each test runs in its own tenant because
 * caps and visibility policies are tenant-wide.
 *
 * Covers: Own + subordinates with a lowered depth cap, cycle rejection (422), and a SCIM
 * enterprise `manager` change that moves the reporting line and the closure, and an unresolvable
 * `manager` reference that keeps the existing line. The SCIM case needs
 * the enterprise sso module (OM_ENABLE_ENTERPRISE_MODULES_SSO=true). The SSO config, its domain and
 * the SCIM token are created through the sso APIs; activation is written through DATABASE_URL
 * because the activate route runs a live OIDC discovery, which the isolated test environment cannot
 * reach (the domain proof is seeded the same way as in the sso fixtures).
 */

const SELLER_FEATURES = ['customers.deals.view', 'customers.deals.manage']
const SCIM_USER_SCHEMA = 'urn:ietf:params:scim:schemas:core:2.0:User'
const SCIM_ENTERPRISE_SCHEMA = 'urn:ietf:params:scim:schemas:extension:enterprise:2.0:User'

type EffectiveAccessBody = { layers?: { relationship?: { reach?: { subordinatesTotal?: number | null } | null } } }

async function subordinatesTotal(tenant: RelationshipTenant, userId: string): Promise<number | null> {
  const query = new URLSearchParams({ userId, feature: 'customers.deals.view', entityId: DEAL_ENTITY })
  const response = await tenant.call('GET', `/api/access_scopes/effective-access?${query}`)
  const body = await readJsonSafe<EffectiveAccessBody>(response)
  expect(response.status(), `GET /api/access_scopes/effective-access: ${JSON.stringify(body)}`).toBe(200)
  return body?.layers?.relationship?.reach?.subordinatesTotal ?? null
}

async function managerOf(tenant: RelationshipTenant, userId: string): Promise<string | null> {
  const response = await tenant.call('GET', `/api/access_scopes/reporting-lines?userId=${userId}`)
  const body = await readJsonSafe<{ items?: Array<{ userId: string; managerUserId: string; source: string }> }>(response)
  expect(response.status(), `GET /api/access_scopes/reporting-lines: ${JSON.stringify(body)}`).toBe(200)
  return body?.items?.find((item) => item.userId === userId)?.managerUserId ?? null
}

test.describe('TC-ACCESS-SCOPES-009: reporting hierarchy', () => {
  test('Own + subordinates honours a lowered depth cap and rejects cycles', async ({ request }) => {
    test.setTimeout(150_000)
    const tenant = await RelationshipTenant.create(request, 'hierarchy')
    try {
      const manager = await tenant.user('manager', SELLER_FEATURES)
      const lead = await tenant.user('lead', SELLER_FEATURES)
      const senior = await tenant.user('senior', SELLER_FEATURES)
      const junior = await tenant.user('junior', SELLER_FEATURES)
      const outsider = await tenant.user('outsider', SELLER_FEATURES)
      for (const [user, boss] of [[lead, manager], [senior, lead], [junior, senior]] as const) {
        const line = await tenant.setManager(user.id, boss.id)
        expect(line.status(), `reporting line ${user.email} -> ${boss.email}: ${await line.text()}`).toBe(200)
      }
      tenant.defer(async () => {
        for (const user of [junior, senior, lead]) await tenant.call('DELETE', `/api/access_scopes/reporting-lines?userId=${user.id}`)
      })
      const managerDeal = await tenant.deal('hierarchy manager', manager.id)
      const leadDeal = await tenant.deal('hierarchy lead', lead.id)
      const seniorDeal = await tenant.deal('hierarchy senior', senior.id)
      const juniorDeal = await tenant.deal('hierarchy junior', junior.id)
      const outsiderDeal = await tenant.deal('hierarchy outsider', outsider.id)
      const all = [managerDeal, leadDeal, seniorDeal, juniorDeal, outsiderDeal]

      await tenant.setPolicy(DEAL_ENTITY, 'own_subordinates')
      expect(await tenant.listIds('/api/customers/deals', manager.token, all), 'the default depth cap reaches three levels')
        .toEqual(sortedIds(managerDeal, leadDeal, seniorDeal, juniorDeal))
      expect(await tenant.listIds('/api/customers/deals', senior.token, all), 'a middle manager sees own and lower deals')
        .toEqual(sortedIds(seniorDeal, juniorDeal))
      expect(await tenant.listIds('/api/customers/deals', manager.token, all, { accessScopeView: 'reports' }), 'the My reports quick filter')
        .toEqual(sortedIds(leadDeal, seniorDeal, juniorDeal))
      expect(await subordinatesTotal(tenant, manager.id)).toBe(3)

      await tenant.setCaps(2, DEFAULT_REPORTING_CAPS.reachCap)
      tenant.defer(() => tenant.setCaps(DEFAULT_REPORTING_CAPS.depthCap, DEFAULT_REPORTING_CAPS.reachCap))
      expect(await tenant.listIds('/api/customers/deals', manager.token, all), 'a depth cap of 2 hides the third level')
        .toEqual(sortedIds(managerDeal, leadDeal, seniorDeal))
      expect((await tenant.call('GET', `/api/customers/deals/${juniorDeal}`, undefined, manager.token)).status()).toBe(404)
      expect(await subordinatesTotal(tenant, manager.id), 'the checker counts subordinates within the cap').toBe(2)

      const cycle = await tenant.setManager(manager.id, senior.id)
      expect(cycle.status(), `a reporting line that closes a cycle: ${await cycle.text()}`).toBe(422)
      expect(await readErrorCode(cycle)).toBe('ACCESS_SCOPE_REPORTING_CYCLE')
      expect(await managerOf(tenant, manager.id), 'the rejected line is not stored').toBeNull()

      const tooDeep = await tenant.setManager(outsider.id, junior.id)
      expect(tooDeep.status(), `a line deeper than the depth cap: ${await tooDeep.text()}`).toBe(422)
      expect(await readErrorCode(tooDeep)).toBe('ACCESS_SCOPE_REPORTING_DEPTH_EXCEEDED')
    } finally {
      await tenant.resetPolicy(DEAL_ENTITY)
      await tenant.cleanup()
    }
  })

  test('a SCIM manager change moves the reporting line and the closure', async ({ request }) => {
    test.skip(process.env.OM_ENABLE_ENTERPRISE_MODULES_SSO !== 'true', 'requires OM_ENABLE_ENTERPRISE_MODULES_SSO=true')
    test.setTimeout(150_000)
    const tenant = await RelationshipTenant.create(request, 'scim')
    try {
      const configResponse = await tenant.call('POST', '/api/sso/config', {
        name: `QA access scopes SCIM ${tenant.marker}`,
        protocol: 'oidc',
        issuer: 'https://accounts.google.com',
        clientId: `client-${tenant.marker}`,
        clientSecret: `secret-${tenant.marker}`,
        jitEnabled: false,
        autoLinkByEmail: false,
      })
      const config = await readJsonSafe<{ id?: string }>(configResponse)
      expect(configResponse.status(), `POST /api/sso/config: ${JSON.stringify(config)}`).toBeLessThan(300)
      const configId = String(config?.id ?? '')
      tenant.defer(async () => {
        await tenant.call('POST', `/api/sso/config/${configId}/activate`, { active: false })
        await tenant.call('DELETE', `/api/sso/config/${configId}`)
      })
      const tokenResponse = await tenant.call('POST', '/api/sso/scim/tokens', { ssoConfigId: configId, name: `QA ${tenant.marker}` })
      const scimToken = await readJsonSafe<{ id?: string; token?: string }>(tokenResponse)
      expect(tokenResponse.status(), 'POST /api/sso/scim/tokens').toBeLessThan(300)
      tenant.defer(async () => { await tenant.call('DELETE', `/api/sso/scim/tokens/${scimToken?.id}`) })
      const domain = `scim-access-scopes-${tenant.marker}.example.com`
      const domainResponse = await tenant.call('POST', `/api/sso/config/${configId}/domains`, { domain })
      expect(domainResponse.status(), `POST domains: ${await domainResponse.text()}`).toBeLessThan(300)
      await seedVerifiedDomainProofs(configId)
      await withClient((client) => client.query(
        'update sso_configs set is_active = true, authorization_user_id = $2, updated_at = now() where id = $1',
        [configId, tenant.admin.id],
      ))

      const provision = async (label: string, managerRef?: string): Promise<{ scimId: string; userId: string }> => {
        const email = `qa-scim-${label}-${tenant.marker}@${domain}`
        const response = await request.fetch('/api/sso/scim/v2/Users', {
          method: 'POST',
          headers: { Authorization: `Bearer ${scimToken?.token}`, 'Content-Type': 'application/scim+json' },
          data: {
            schemas: [SCIM_USER_SCHEMA, SCIM_ENTERPRISE_SCHEMA],
            userName: email,
            displayName: `QA SCIM ${label}`,
            name: { givenName: 'QA', familyName: label },
            emails: [{ value: email, type: 'work', primary: true }],
            active: true,
            externalId: `ext-${label}-${tenant.marker}`,
            ...(managerRef ? { [SCIM_ENTERPRISE_SCHEMA]: { manager: { value: managerRef } } } : {}),
          },
        })
        const body = await readJsonSafe<{ id?: string }>(response)
        expect(response.status(), `SCIM create ${label}: ${JSON.stringify(body)}`).toBe(201)
        const scimId = String(body?.id ?? '')
        const userId = await withClient(async (client) => {
          const result = await client.query<{ user_id: string }>('select user_id from sso_identities where id = $1', [scimId])
          return result.rows[0]?.user_id ?? ''
        })
        expect(userId, `SCIM identity ${label} maps to a user`).not.toBe('')
        tenant.defer(async () => {
          await request.fetch(`/api/sso/scim/v2/Users/${scimId}`, {
            method: 'DELETE',
            headers: { Authorization: `Bearer ${scimToken?.token}` },
          }).catch(() => undefined)
        })
        return { scimId, userId }
      }

      const firstManager = await provision('first-manager')
      const secondManager = await provision('second-manager')
      const report = await provision('report', firstManager.scimId)

      await expect.poll(() => managerOf(tenant, report.userId), { message: 'SCIM create sets the reporting line' })
        .toBe(firstManager.userId)
      expect(await subordinatesTotal(tenant, firstManager.userId)).toBe(1)
      expect(await subordinatesTotal(tenant, secondManager.userId)).toBe(0)

      const patch = await request.fetch(`/api/sso/scim/v2/Users/${report.scimId}`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${scimToken?.token}`, 'Content-Type': 'application/scim+json' },
        data: {
          schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'],
          Operations: [{ op: 'replace', path: `${SCIM_ENTERPRISE_SCHEMA}:manager`, value: { value: secondManager.scimId } }],
        },
      })
      expect(patch.status(), `SCIM manager change: ${await patch.text()}`).toBe(200)

      await expect.poll(() => managerOf(tenant, report.userId), { message: 'SCIM patch moves the reporting line' })
        .toBe(secondManager.userId)
      expect(await subordinatesTotal(tenant, firstManager.userId), 'the old manager loses the closure row').toBe(0)
      expect(await subordinatesTotal(tenant, secondManager.userId), 'the new manager gains the closure row').toBe(1)

      const unresolvable = await request.fetch(`/api/sso/scim/v2/Users/${report.scimId}`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${scimToken?.token}`, 'Content-Type': 'application/scim+json' },
        data: {
          schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'],
          Operations: [{ op: 'replace', path: `${SCIM_ENTERPRISE_SCHEMA}:manager`, value: { value: `ext-not-provisioned-${tenant.marker}` } }],
        },
      })
      expect(unresolvable.status(), `SCIM unresolvable manager: ${await unresolvable.text()}`).toBe(200)
      expect(await managerOf(tenant, report.userId), 'an unresolvable manager keeps the existing reporting line').toBe(secondManager.userId)
      expect(await subordinatesTotal(tenant, secondManager.userId)).toBe(1)
    } finally {
      await tenant.cleanup()
    }
  })
})
