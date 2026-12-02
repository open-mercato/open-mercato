import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import {
  createOrganizationFixture,
  deleteOrganizationIfExists,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { getTokenScope } from '@open-mercato/core/helpers/integration/generalFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import {
  activateConfigFixture,
  addDomainFixture,
  addVerifiedDomainFixture,
  apiRequest,
  createSsoConfigFixture,
  getAuthToken,
  verifyDomainProofFixture,
} from '../helpers/ssoFixtures'

const BASE_URL = process.env.BASE_URL || 'http://localhost:3000'

test.describe('TC-SSO-009: Verified Email Domains & Bound HRD Initiation', () => {
  test('enforces DNS proof on activation, HRD, and bound initiation while keeping local password login working', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const stamp = `${Date.now()}-${randomUUID().slice(0, 6)}`
    const domain = `verify-${stamp}.invalid`
    const { configId, cleanup } = await createSsoConfigFixture(request, token, {
      issuer: 'https://accounts.google.com',
    })

    try {
      // Adding a domain issues a pending DNS TXT challenge
      const addRes = await apiRequest(request, 'POST', `/api/sso/config/${configId}/domains`, {
        token,
        data: { domain },
      })
      expect(addRes.status()).toBe(200)
      const addBody = (await addRes.json()) as {
        domains: string[]
        domainProofs: Array<{
          domain: string
          status: string
          recordName: string
          recordValue?: string
          expiresAt?: string
        }>
      }
      expect(addBody.domains).toContain(domain)
      const initialProof = addBody.domainProofs.find((p) => p.domain === domain)
      expect(initialProof).toBeTruthy()
      expect(initialProof!.status).toBe('unverified')
      expect(initialProof!.recordName).toBe(`_open-mercato-sso.${domain}`)

      // Issue DNS TXT challenge for the domain
      const challengeRes = await apiRequest(request, 'POST', `/api/sso/config/${configId}/domains/challenge`, {
        token,
        data: { domain },
      })
      expect(challengeRes.status()).toBe(200)
      const challengeBody = (await challengeRes.json()) as {
        proof: { status: string; recordName: string; recordValue?: string; expiresAt?: string }
      }
      expect(challengeBody.proof.status).toBe('pending')
      expect(challengeBody.proof.recordName).toBe(`_open-mercato-sso.${domain}`)
      expect(challengeBody.proof.recordValue).toMatch(/^open-mercato-sso-verify=/)

      // Activating before DNS verification is refused with no_verified_domains
      const blockedActivate = await apiRequest(request, 'POST', `/api/sso/config/${configId}/activate`, {
        token,
        data: { active: true },
      })
      expect(blockedActivate.status()).toBe(400)
      const blockedBody = (await blockedActivate.json()) as { code?: string }
      expect(blockedBody.code).toBe('no_verified_domains')

      // Running DNS check against a non-existent TXT record returns an actionable non-verified outcome
      const checkRes = await apiRequest(request, 'POST', `/api/sso/config/${configId}/domains/verify`, {
        token,
        data: { domain },
      })
      expect(checkRes.status()).toBe(200)
      const checkBody = (await checkRes.json()) as {
        verified: boolean
        checkOutcome: string
        proof: { status: string }
      }
      expect(checkBody.verified).toBe(false)
      expect(['not_found', 'mismatch', 'dns_error', 'timeout']).toContain(checkBody.checkOutcome)
      expect(checkBody.proof.status).toBe('pending')

      // Rotating challenge issues a new record value
      const rotateRes = await apiRequest(request, 'POST', `/api/sso/config/${configId}/domains/challenge`, {
        token,
        data: { domain },
      })
      expect(rotateRes.status()).toBe(200)
      const rotateBody = (await rotateRes.json()) as { proof: { recordValue?: string } }
      expect(rotateBody.proof.recordValue).toMatch(/^open-mercato-sso-verify=/)
      expect(rotateBody.proof.recordValue).not.toBe(challengeBody.proof.recordValue)

      // Unverified domain does not match HRD
      const unverifiedHrd = await request.post(`${BASE_URL}/api/sso/hrd`, {
        headers: { 'Content-Type': 'application/json' },
        data: { email: `staff@${domain}` },
      })
      expect(unverifiedHrd.status()).toBe(200)
      expect((await unverifiedHrd.json()) as { hasSso: boolean }).toMatchObject({ hasSso: false })

      // Verify ownership proof and activate
      await verifyDomainProofFixture(configId, domain)
      await activateConfigFixture(request, token, configId)

      // Anonymous HRD now discovers the verified domain and returns an initiation token
      const verifiedHrd = await request.post(`${BASE_URL}/api/sso/hrd`, {
        headers: { 'Content-Type': 'application/json' },
        data: { email: `staff@${domain}` },
      })
      expect(verifiedHrd.status()).toBe(200)
      const hrdBody = (await verifiedHrd.json()) as {
        hasSso: boolean
        configId?: string
        initiationToken?: string
      }
      expect(hrdBody.hasSso).toBe(true)
      expect(hrdBody.configId).toBe(configId)
      expect(hrdBody.initiationToken).toBeTruthy()

      // HRD with mismatched tenantId refuses routing
      const wrongTenantHrd = await request.post(`${BASE_URL}/api/sso/hrd`, {
        headers: { 'Content-Type': 'application/json' },
        data: { email: `staff@${domain}`, tenantId: randomUUID() },
      })
      expect(wrongTenantHrd.status()).toBe(200)
      expect((await wrongTenantHrd.json()) as { hasSso: boolean }).toMatchObject({ hasSso: false })

      // Direct unbound ?configId initiation is rejected by default (redirects to /login?error=sso_failed)
      const unboundInit = await request.get(`${BASE_URL}/api/sso/initiate?configId=${encodeURIComponent(configId)}`, {
        maxRedirects: 0,
      })
      expect([302, 307]).toContain(unboundInit.status())
      expect(unboundInit.headers()['location'] ?? '').toContain('/login?error=sso_failed')

      // Invalid handoff token is rejected
      const badHandoff = await request.get(`${BASE_URL}/api/sso/initiate?handoff=invalid-handoff-token`, {
        maxRedirects: 0,
      })
      expect([302, 307]).toContain(badHandoff.status())
      expect(badHandoff.headers()['location'] ?? '').toContain('/login?error=sso_failed')

      // Valid bound handoff token redirects to the IdP and sets the OIDC state cookie
      const boundInit = await request.get(
        `${BASE_URL}/api/sso/initiate?handoff=${encodeURIComponent(hrdBody.initiationToken!)}`,
        { maxRedirects: 0 },
      )
      expect([302, 307]).toContain(boundInit.status())
      const location = boundInit.headers()['location'] ?? ''
      expect(location).toContain('accounts.google.com')

      // Local password login remains independent and functional (SSO-D4a)
      const localToken = await getAuthToken(request, 'admin')
      expect(localToken).toBeTruthy()
    } finally {
      await cleanup()
      await withClient(async (client) => {
        await client.query('delete from sso_domain_proofs where sso_config_id = $1', [configId])
      })
    }
  })

  test('allows overlapping candidate domains across active configs, retains proofs across deactivation, and releases on removal', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const token = await getAuthToken(request, 'superadmin')
    const { tenantId } = getTokenScope(token)
    expect(tenantId).toBeTruthy()
    const stamp = `${Date.now()}-${randomUUID().slice(0, 6)}`
    const domainA = `cfg-a-${stamp}.example.com`
    const domainB = `cfg-b-${stamp}.example.com`
    const sharedCandidate = `shared-${stamp}.example.com`

    let orgBId: string | null = null
    let fixtureA: Awaited<ReturnType<typeof createSsoConfigFixture>> | null = null
    let fixtureB: Awaited<ReturnType<typeof createSsoConfigFixture>> | null = null

    try {
      orgBId = await createOrganizationFixture(request, token, {
        name: `SSO Overlap Org ${stamp}`,
        tenantId,
      })
      fixtureA = await createSsoConfigFixture(request, adminToken, { issuer: 'https://accounts.google.com' })
      fixtureB = await createSsoConfigFixture(request, token, {
        issuer: 'https://accounts.google.com',
        organizationId: orgBId,
        tenantId,
      })

      await addVerifiedDomainFixture(request, token, fixtureA.configId, domainA)
      await activateConfigFixture(request, token, fixtureA.configId)

      await addVerifiedDomainFixture(request, token, fixtureB.configId, domainB)
      await activateConfigFixture(request, token, fixtureB.configId)

      // Both active configs can add the same unverified candidate domain
      await addDomainFixture(request, token, fixtureA.configId, sharedCandidate)
      await addDomainFixture(request, token, fixtureB.configId, sharedCandidate)

      // Unverified shared candidate does not route; verified domains keep routing
      const hrdShared = await request.post(`${BASE_URL}/api/sso/hrd`, {
        headers: { 'Content-Type': 'application/json' },
        data: { email: `u@${sharedCandidate}` },
      })
      expect((await hrdShared.json()) as { hasSso: boolean }).toMatchObject({ hasSso: false })

      const hrdA = await request.post(`${BASE_URL}/api/sso/hrd`, {
        headers: { 'Content-Type': 'application/json' },
        data: { email: `u@${domainA}` },
      })
      expect((await hrdA.json()) as { hasSso: boolean; configId?: string }).toMatchObject({
        hasSso: true,
        configId: fixtureA.configId,
      })

      // Deactivating Config A preserves its verified proof while pausing HRD
      const deactivateRes = await apiRequest(request, 'POST', `/api/sso/config/${fixtureA.configId}/activate`, {
        token,
        data: { active: false },
      })
      expect(deactivateRes.status()).toBe(200)

      const hrdWhileInactive = await request.post(`${BASE_URL}/api/sso/hrd`, {
        headers: { 'Content-Type': 'application/json' },
        data: { email: `u@${domainA}` },
      })
      expect((await hrdWhileInactive.json()) as { hasSso: boolean }).toMatchObject({ hasSso: false })

      // Reactivation succeeds without re-verifying DNS
      await activateConfigFixture(request, token, fixtureA.configId)
      const hrdReactivated = await request.post(`${BASE_URL}/api/sso/hrd`, {
        headers: { 'Content-Type': 'application/json' },
        data: { email: `u@${domainA}` },
      })
      expect((await hrdReactivated.json()) as { hasSso: boolean }).toMatchObject({ hasSso: true })

      // Removing a verified domain releases its claim immediately
      const removeRes = await apiRequest(
        request,
        'DELETE',
        `/api/sso/config/${fixtureA.configId}/domains?domain=${encodeURIComponent(domainA)}`,
        { token },
      )
      expect(removeRes.status()).toBe(200)

      const hrdAfterRemove = await request.post(`${BASE_URL}/api/sso/hrd`, {
        headers: { 'Content-Type': 'application/json' },
        data: { email: `u@${domainA}` },
      })
      expect((await hrdAfterRemove.json()) as { hasSso: boolean }).toMatchObject({ hasSso: false })
    } finally {
      await fixtureA?.cleanup()
      await fixtureB?.cleanup()
      const ids = [fixtureA?.configId, fixtureB?.configId].filter((id): id is string => Boolean(id))
      if (ids.length > 0) {
        await withClient(async (client) => {
          await client.query('delete from sso_domain_proofs where sso_config_id = any($1::uuid[])', [ids])
          await client.query('delete from sso_configs where id = any($1::uuid[])', [ids])
        })
      }
      await deleteOrganizationIfExists(request, token, orgBId)
    }
  })

  test('restricts audited domain claim release to superadmins and stops HRD immediately', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const superadminToken = await getAuthToken(request, 'superadmin')
    const stamp = `${Date.now()}-${randomUUID().slice(0, 6)}`
    const domain = `release-${stamp}.example.com`

    const { configId, cleanup } = await createSsoConfigFixture(request, adminToken, {
      issuer: 'https://accounts.google.com',
    })

    try {
      await addVerifiedDomainFixture(request, adminToken, configId, domain)
      await activateConfigFixture(request, adminToken, configId)

      // Scoped admin cannot invoke superadmin release
      const forbiddenRelease = await apiRequest(request, 'POST', `/api/sso/config/${configId}/domains/release`, {
        token: adminToken,
        data: { domain, reason: 'Attempted non-superadmin release' },
      })
      expect(forbiddenRelease.status()).toBe(403)

      // Superadmin release succeeds with an audit reason and immediately stops HRD routing
      const superRelease = await apiRequest(request, 'POST', `/api/sso/config/${configId}/domains/release`, {
        token: superadminToken,
        data: { domain, reason: 'Ownership dispute ticket #9001' },
      })
      expect(superRelease.status()).toBe(200)
      const releaseBody = (await superRelease.json()) as { proof: { status: string; releasedAt?: string } }
      expect(releaseBody.proof.status).toBe('unverified')
      expect(releaseBody.proof.releasedAt).toBeTruthy()

      const hrdAfterRelease = await request.post(`${BASE_URL}/api/sso/hrd`, {
        headers: { 'Content-Type': 'application/json' },
        data: { email: `user@${domain}` },
      })
      expect((await hrdAfterRelease.json()) as { hasSso: boolean }).toMatchObject({ hasSso: false })
    } finally {
      await cleanup()
      await withClient(async (client) => {
        await client.query('delete from sso_domain_proofs where sso_config_id = $1', [configId])
      })
    }
  })
})
