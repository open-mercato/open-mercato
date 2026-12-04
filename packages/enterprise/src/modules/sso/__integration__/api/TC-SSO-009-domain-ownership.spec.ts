import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { createOrganizationFixture, deleteOrganizationIfExists } from '@open-mercato/core/helpers/integration/authFixtures'
import { getTokenContext } from '@open-mercato/core/helpers/integration/generalFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { apiRequest, addDomainFixture, createSsoConfigFixture, getAuthToken, seedVerifiedDomainProofs } from '../helpers/ssoFixtures'

type VerificationRow = { domain: string; status: string; recordName: string; recordValue: string | null; challengeVersion: string | null }
type VerificationState = { ownershipEnforced: boolean; domains: string[]; verification: VerificationRow[] }
type HrdBody = { hasSso: boolean; configId?: string; handoff?: string }

const BASE_URL = process.env.BASE_URL || 'http://localhost:3000'

async function hrdLookup(request: APIRequestContext, email: string, tenantId?: string): Promise<HrdBody> {
  const response = await request.post(`${BASE_URL}/api/sso/hrd`, { data: { email, ...(tenantId ? { tenantId } : {}) } })
  expect(response.ok()).toBeTruthy()
  return await response.json() as HrdBody
}

async function readVerification(request: APIRequestContext, token: string, configId: string): Promise<VerificationState> {
  const response = await apiRequest(request, 'GET', `/api/sso/config/${configId}/domains`, { token })
  expect(response.status()).toBe(200)
  return await response.json() as VerificationState
}

test.describe('TC-SSO-009: SSO email-domain ownership verification (#10684)', () => {
  test('unverified claims never route, first verified owner wins, and only an operator releases the claim', async ({ request }) => {
    test.setTimeout(120_000)
    const superadminToken = await getAuthToken(request, 'superadmin')
    const adminToken = await getAuthToken(request, 'admin')
    const { tenantId } = getTokenContext(adminToken)
    const stamp = randomUUID().slice(0, 8)
    const contested = `victim-${stamp}.example.com`
    const ownerDomain = `owner-${stamp}.example.com`
    let ownerOrganizationId: string | null = null
    let squatterOrganizationId: string | null = null
    const cleanups: Array<() => Promise<void>> = []
    const configIds: string[] = []

    try {
      squatterOrganizationId = await createOrganizationFixture(request, superadminToken, { name: `SSO squatter ${stamp}`, tenantId })
      ownerOrganizationId = await createOrganizationFixture(request, superadminToken, { name: `SSO owner ${stamp}`, tenantId })
      const squatter = await createSsoConfigFixture(request, superadminToken, { organizationId: squatterOrganizationId, tenantId, issuer: 'https://idp.attacker.example' })
      const owner = await createSsoConfigFixture(request, superadminToken, { organizationId: ownerOrganizationId, tenantId, issuer: 'https://accounts.google.com' })
      cleanups.push(squatter.cleanup, owner.cleanup)
      configIds.push(squatter.configId, owner.configId)

      await addDomainFixture(request, superadminToken, squatter.configId, contested)
      const initial = await readVerification(request, superadminToken, squatter.configId)
      test.skip(!initial.ownershipEnforced, 'Domain ownership enforcement is disabled in this environment')
      expect(initial.verification).toEqual([expect.objectContaining({ domain: contested, status: 'unverified', recordValue: null })])

      const refusedActivation = await apiRequest(request, 'POST', `/api/sso/config/${squatter.configId}/activate`, {
        token: superadminToken, data: { active: true },
      })
      expect(refusedActivation.status()).toBe(400)

      await withClient(async (client) => {
        await client.query('update sso_configs set is_active = true where id = $1', [squatter.configId])
      })
      expect(await hrdLookup(request, `alice@${contested}`)).toEqual({ hasSso: false })

      const challenge = await apiRequest(request, 'POST', `/api/sso/config/${squatter.configId}/domains/challenge`, {
        token: superadminToken, data: { domain: contested },
      })
      expect(challenge.status()).toBe(200)
      const issued = (await challenge.json() as { verification: VerificationRow }).verification
      expect(issued.status).toBe('pending')
      expect(issued.recordName).toBe(`_om-sso-challenge.${contested}`)
      expect(issued.recordValue).toMatch(/^om-sso-domain-verification=/)

      const check = await apiRequest(request, 'POST', `/api/sso/config/${squatter.configId}/domains/verify`, {
        token: superadminToken, data: { domain: contested, challengeVersion: issued.challengeVersion },
      })
      expect(check.status()).toBe(200)
      const checked = await check.json() as { result: string; verification: VerificationRow }
      expect(checked.result).not.toBe('verified')
      expect(checked.verification.status).toBe('pending')
      expect(await hrdLookup(request, `alice@${contested}`)).toEqual({ hasSso: false })

      const ownerAdd = await apiRequest(request, 'POST', `/api/sso/config/${owner.configId}/domains`, {
        token: superadminToken, data: { domain: contested },
      })
      expect(ownerAdd.status()).toBe(200)
      await addDomainFixture(request, superadminToken, owner.configId, ownerDomain)
      await seedVerifiedDomainProofs(owner.configId, [contested])
      await withClient(async (client) => {
        await client.query('update sso_configs set is_active = true where id = $1', [owner.configId])
      })

      const routed = await hrdLookup(request, `alice@${contested}`)
      expect(routed).toMatchObject({ hasSso: true, configId: owner.configId })
      expect(typeof routed.handoff).toBe('string')
      expect(await hrdLookup(request, `alice@${contested}`, tenantId)).toMatchObject({ hasSso: true, configId: owner.configId })
      expect(await hrdLookup(request, `alice@${contested}`, randomUUID())).toEqual({ hasSso: false })
      expect(await hrdLookup(request, `alice@${ownerDomain}`)).toEqual({ hasSso: false })

      const squatterVerify = await apiRequest(request, 'POST', `/api/sso/config/${squatter.configId}/domains/verify`, {
        token: superadminToken, data: { domain: contested },
      })
      expect([200, 409]).toContain(squatterVerify.status())
      expect((await readVerification(request, superadminToken, squatter.configId)).verification[0]?.status).not.toBe('verified')

      const bareInitiate = await request.get(`${BASE_URL}/api/sso/initiate?configId=${squatter.configId}`, { maxRedirects: 0 })
      expect(bareInitiate.status()).toBe(307)
      expect(bareInitiate.headers()['location']).toContain('/login?error=sso_failed')
      const foreignHandoff = await request.get(
        `${BASE_URL}/api/sso/initiate?configId=${squatter.configId}&handoff=${encodeURIComponent(routed.handoff!)}`,
        { maxRedirects: 0 },
      )
      expect(foreignHandoff.headers()['location']).toContain('/login?error=sso_failed')

      const tenantRelease = await apiRequest(request, 'POST', '/api/sso/domains/release', {
        token: adminToken, data: { domain: contested, reason: 'not mine' },
      })
      expect(tenantRelease.status()).toBe(403)
      const operatorRelease = await apiRequest(request, 'POST', '/api/sso/domains/release', {
        token: superadminToken, data: { domain: contested, reason: `QA dispute ${stamp}` },
      })
      expect(operatorRelease.status()).toBe(200)
      expect(await hrdLookup(request, `alice@${contested}`)).toEqual({ hasSso: false })
    } finally {
      for (const cleanup of cleanups) await cleanup().catch(() => undefined)
      if (configIds.length > 0) {
        await withClient(async (client) => {
          await client.query('delete from sso_domain_proofs where sso_config_id = any($1::uuid[])', [configIds])
          await client.query('delete from sso_configs where id = any($1::uuid[])', [configIds])
        }).catch(() => undefined)
      }
      await deleteOrganizationIfExists(request, superadminToken, squatterOrganizationId)
      await deleteOrganizationIfExists(request, superadminToken, ownerOrganizationId)
    }
  })
})
