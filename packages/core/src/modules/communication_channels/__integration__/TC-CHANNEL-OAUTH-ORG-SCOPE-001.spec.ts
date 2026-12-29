import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = {
  dependsOnModules: ['communication_channels', 'integrations', 'channel_gmail'],
}

function extractStateCookieValue(setCookieHeader: string | undefined): string {
  if (!setCookieHeader) return ''
  const match = setCookieHeader.match(/om_cc_oauth_state=([^;]+)/)
  return match ? match[1] : ''
}

/**
 * TC-CHANNEL-OAUTH-ORG-SCOPE-001 — Validated selected-organization scoping
 * across communication_channels OAuth status, initiate, and callback routes.
 *
 * Covers the GHSA-gc7f-6wj9-chc2 cross-organization scope class for non-calendar
 * OAuth providers (`gmail`):
 * 1. Org-B-only principal (home org = Org A, role granted only in Org B) selecting
 *    Org B gets 200 status/initiate scoped to Org B's OAuth client credentials and
 *    is denied (403) on Org A or malformed `om_selected_org`.
 * 2. Multi-org principal (home org = Org A, role granted in [Org A, Org B]) sees
 *    independent per-organization readiness and `client_id` values when switching
 *    between Org A and Org B, never falling back to raw home `auth.orgId`.
 * 3. Switching organizations from Org B to Org A between `initiate` and `callback`
 *    is rejected with 302 `code=organization_mismatch` for both principals.
 */
test.describe('TC-CHANNEL-OAUTH-ORG-SCOPE-001: OAuth routes enforce validated selected organization', () => {
  test('scopes Gmail OAuth status, initiate, and callback to the selected organization', async ({ request }) => {
    test.slow()
    const stamp = Date.now()
    const orgAClientId = ['qa-oauth-org-a-client', String(stamp)].join('-')
    const orgAClientSecret = ['qa-oauth-org-a-value', String(stamp)].join('-')
    const orgBClientId = ['qa-oauth-org-b-client', String(stamp)].join('-')
    const orgBClientSecret = ['qa-oauth-org-b-value', String(stamp)].join('-')
    const password = ['QaOauthScope!', String(stamp)].join('')

    let superadminToken: string | null = null
    let orgAId: string | null = null
    let orgBId: string | null = null
    let orgBOnlyRoleId: string | null = null
    let multiOrgRoleId: string | null = null
    let orgBOnlyUserId: string | null = null
    let multiOrgUserId: string | null = null

    try {
      superadminToken = await getAuthToken(request, 'superadmin')
      const { tenantId } = getTokenContext(superadminToken)

      // Probe that `channel_gmail` integration and credentials endpoint are available.
      const credProbe = await apiRequest(request, 'GET', '/api/integrations/channel_gmail/credentials', {
        token: superadminToken,
      })
      test.skip(
        credProbe.status() === 404 || credProbe.status() === 503,
        `channel_gmail integration credentials endpoint unavailable (status ${credProbe.status()})`,
      )
      expect(credProbe.status()).toBe(200)

      orgAId = await createOrganizationFixture(request, superadminToken, {
        name: `QA OAuth Scope Org A ${stamp}`,
        tenantId,
      })
      orgBId = await createOrganizationFixture(request, superadminToken, {
        name: `QA OAuth Scope Org B ${stamp}`,
        tenantId,
      })

      orgBOnlyRoleId = await createRoleFixture(request, superadminToken, {
        name: `qa_oauth_scope_b_only_${stamp}`,
        tenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: orgBOnlyRoleId,
        features: ['communication_channels.connect_user_channel'],
        organizations: [orgBId],
      })

      multiOrgRoleId = await createRoleFixture(request, superadminToken, {
        name: `qa_oauth_scope_multi_${stamp}`,
        tenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: multiOrgRoleId,
        features: ['communication_channels.connect_user_channel'],
        organizations: [orgAId, orgBId],
      })

      const orgBOnlyEmail = `qa-oauth-b-only-${stamp}@acme.com`
      const multiOrgEmail = `qa-oauth-multi-${stamp}@acme.com`

      // Both users have Org A as their home organization in the JWT.
      orgBOnlyUserId = await createUserFixture(request, superadminToken, {
        email: orgBOnlyEmail,
        password,
        organizationId: orgAId,
        roles: [orgBOnlyRoleId],
        name: 'QA OAuth Org B Only User',
      })
      multiOrgUserId = await createUserFixture(request, superadminToken, {
        email: multiOrgEmail,
        password,
        organizationId: orgAId,
        roles: [multiOrgRoleId],
        name: 'QA OAuth Multi Org User',
      })

      const orgBOnlyToken = await getAuthToken(request, orgBOnlyEmail, password)
      const multiOrgToken = await getAuthToken(request, multiOrgEmail, password)

      // Configure Gmail OAuth client credentials ONLY in Org B first.
      const saveOrgBCreds = await apiRequest(request, 'PUT', '/api/integrations/channel_gmail/credentials', {
        token: superadminToken,
        headers: { Cookie: `om_selected_org=${orgBId}` },
        data: { credentials: { clientId: orgBClientId, clientSecret: orgBClientSecret } },
      })
      expect(saveOrgBCreds.status(), 'saving Org B Gmail OAuth credentials should succeed').toBe(200)

      const orgAHeaders = { Cookie: `om_selected_org=${orgAId}` }
      const orgBHeaders = { Cookie: `om_selected_org=${orgBId}` }
      const allOrgsHeaders = { Cookie: 'om_selected_org=__all__' }
      const malformedHeaders = { Cookie: 'om_selected_org=not-a-valid-uuid' }

      // 1. Multi-org user (home=Org A): Org A is unconfigured, Org B is configured.
      const multiStatusA = await apiRequest(request, 'GET', '/api/communication_channels/oauth/gmail/status', {
        token: multiOrgToken,
        headers: orgAHeaders,
      })
      expect(multiStatusA.status()).toBe(200)
      expect(await readJsonSafe<{ configured?: boolean }>(multiStatusA)).toEqual({ configured: false })

      const multiStatusB = await apiRequest(request, 'GET', '/api/communication_channels/oauth/gmail/status', {
        token: multiOrgToken,
        headers: orgBHeaders,
      })
      expect(multiStatusB.status()).toBe(200)
      expect(await readJsonSafe<{ configured?: boolean }>(multiStatusB)).toEqual({ configured: true })

      const multiInitA = await apiRequest(request, 'POST', '/api/communication_channels/oauth/gmail/initiate', {
        token: multiOrgToken,
        headers: orgAHeaders,
        data: {},
      })
      expect(multiInitA.status()).toBe(409)
      expect(await readJsonSafe<{ code?: string }>(multiInitA)).toMatchObject({
        code: 'oauth_client_not_configured',
      })

      const multiInitB = await apiRequest(request, 'POST', '/api/communication_channels/oauth/gmail/initiate', {
        token: multiOrgToken,
        headers: orgBHeaders,
        data: {},
      })
      expect(multiInitB.status()).toBe(200)
      const multiInitBBody = await readJsonSafe<{ authorizeUrl?: string }>(multiInitB)
      expect(multiInitBBody?.authorizeUrl).toBeTruthy()
      const multiAuthorizeUrl = new URL(multiInitBBody!.authorizeUrl!)
      expect(multiAuthorizeUrl.searchParams.get('client_id')).toBe(orgBClientId)
      const multiStateParam = multiAuthorizeUrl.searchParams.get('state')
      expect(multiStateParam).toBeTruthy()
      const multiStateCookie = extractStateCookieValue(multiInitB.headers()['set-cookie'])
      expect(multiStateCookie).toBeTruthy()

      // Switching from Org B back to home Org A before callback must fail with organization_mismatch.
      const multiCallbackSwitched = await request.fetch(
        `/api/communication_channels/oauth/gmail/callback?code=qa-test-code&state=${encodeURIComponent(multiStateParam!)}`,
        {
          method: 'GET',
          maxRedirects: 0,
          headers: {
            Authorization: `Bearer ${multiOrgToken}`,
            Cookie: `om_cc_oauth_state=${multiStateCookie}; om_selected_org=${orgAId}`,
          },
        },
      )
      expect(multiCallbackSwitched.status()).toBe(302)
      const multiCallbackLocation = new URL(multiCallbackSwitched.headers()['location'], 'http://localhost')
      expect(multiCallbackLocation.searchParams.get('oauth')).toBe('error')
      expect(multiCallbackLocation.searchParams.get('code')).toBe('organization_mismatch')

      // 2. Org-B-only user (home=Org A, feature granted ONLY in Org B):
      //    Org B selection succeeds; Org A and malformed selections are forbidden (403).
      const bOnlyStatusB = await apiRequest(request, 'GET', '/api/communication_channels/oauth/gmail/status', {
        token: orgBOnlyToken,
        headers: orgBHeaders,
      })
      expect(bOnlyStatusB.status()).toBe(200)
      expect(await readJsonSafe<{ configured?: boolean }>(bOnlyStatusB)).toEqual({ configured: true })

      const bOnlyStatusA = await apiRequest(request, 'GET', '/api/communication_channels/oauth/gmail/status', {
        token: orgBOnlyToken,
        headers: orgAHeaders,
      })
      expect(bOnlyStatusA.status()).toBe(403)

      const bOnlyStatusMalformed = await apiRequest(request, 'GET', '/api/communication_channels/oauth/gmail/status', {
        token: orgBOnlyToken,
        headers: malformedHeaders,
      })
      expect(bOnlyStatusMalformed.status()).toBe(403)

      const bOnlyStatusAllOrgs = await apiRequest(request, 'GET', '/api/communication_channels/oauth/gmail/status', {
        token: orgBOnlyToken,
        headers: allOrgsHeaders,
      })
      expect(bOnlyStatusAllOrgs.status()).toBe(403)

      const bOnlyInitA = await apiRequest(request, 'POST', '/api/communication_channels/oauth/gmail/initiate', {
        token: orgBOnlyToken,
        headers: orgAHeaders,
        data: {},
      })
      expect(bOnlyInitA.status()).toBe(403)

      const bOnlyInitMalformed = await apiRequest(request, 'POST', '/api/communication_channels/oauth/gmail/initiate', {
        token: orgBOnlyToken,
        headers: malformedHeaders,
        data: {},
      })
      expect(bOnlyInitMalformed.status()).toBe(403)

      const bOnlyInitAllOrgs = await apiRequest(request, 'POST', '/api/communication_channels/oauth/gmail/initiate', {
        token: orgBOnlyToken,
        headers: allOrgsHeaders,
        data: {},
      })
      expect(bOnlyInitAllOrgs.status()).toBe(403)

      // Unrestricted superadmin under All organizations keeps profile (null) scope without 403.
      const superadminStatusAllOrgs = await apiRequest(request, 'GET', '/api/communication_channels/oauth/gmail/status', {
        token: superadminToken,
        headers: allOrgsHeaders,
      })
      expect(superadminStatusAllOrgs.status()).toBe(200)

      const bOnlyInitB = await apiRequest(request, 'POST', '/api/communication_channels/oauth/gmail/initiate', {
        token: orgBOnlyToken,
        headers: orgBHeaders,
        data: {},
      })
      expect(bOnlyInitB.status()).toBe(200)
      const bOnlyInitBBody = await readJsonSafe<{ authorizeUrl?: string }>(bOnlyInitB)
      expect(bOnlyInitBBody?.authorizeUrl).toBeTruthy()
      const bOnlyAuthorizeUrl = new URL(bOnlyInitBBody!.authorizeUrl!)
      expect(bOnlyAuthorizeUrl.searchParams.get('client_id')).toBe(orgBClientId)
      const bOnlyStateParam = bOnlyAuthorizeUrl.searchParams.get('state')
      expect(bOnlyStateParam).toBeTruthy()
      const bOnlyStateCookie = extractStateCookieValue(bOnlyInitB.headers()['set-cookie'])
      expect(bOnlyStateCookie).toBeTruthy()

      const bOnlyCallbackOrgA = await request.fetch(
        `/api/communication_channels/oauth/gmail/callback?code=qa-test-code&state=${encodeURIComponent(bOnlyStateParam!)}`,
        {
          method: 'GET',
          maxRedirects: 0,
          headers: {
            Authorization: `Bearer ${orgBOnlyToken}`,
            Cookie: `om_cc_oauth_state=${bOnlyStateCookie}; om_selected_org=${orgAId}`,
          },
        },
      )
      expect(bOnlyCallbackOrgA.status()).toBe(302)
      const bOnlyCallbackLocation = new URL(bOnlyCallbackOrgA.headers()['location'], 'http://localhost')
      expect(bOnlyCallbackLocation.searchParams.get('oauth')).toBe('error')
      expect(bOnlyCallbackLocation.searchParams.get('code')).toBe('organization_mismatch')

      // 3. Now configure distinct credentials in Org A as well and verify Org B selection
      //    never leaks Org A's client_id for either multi-org or Org-B-only principals.
      const saveOrgACreds = await apiRequest(request, 'PUT', '/api/integrations/channel_gmail/credentials', {
        token: superadminToken,
        headers: orgAHeaders,
        data: { credentials: { clientId: orgAClientId, clientSecret: orgAClientSecret } },
      })
      expect(saveOrgACreds.status(), 'saving Org A Gmail OAuth credentials should succeed').toBe(200)

      const multiInitAAfter = await apiRequest(request, 'POST', '/api/communication_channels/oauth/gmail/initiate', {
        token: multiOrgToken,
        headers: orgAHeaders,
        data: {},
      })
      expect(multiInitAAfter.status()).toBe(200)
      const multiInitAUrl = new URL((await readJsonSafe<{ authorizeUrl?: string }>(multiInitAAfter))!.authorizeUrl!)
      expect(multiInitAUrl.searchParams.get('client_id')).toBe(orgAClientId)

      const multiInitBAfter = await apiRequest(request, 'POST', '/api/communication_channels/oauth/gmail/initiate', {
        token: multiOrgToken,
        headers: orgBHeaders,
        data: {},
      })
      expect(multiInitBAfter.status()).toBe(200)
      const multiInitBUrl = new URL((await readJsonSafe<{ authorizeUrl?: string }>(multiInitBAfter))!.authorizeUrl!)
      expect(multiInitBUrl.searchParams.get('client_id')).toBe(orgBClientId)

      const bOnlyInitBAfter = await apiRequest(request, 'POST', '/api/communication_channels/oauth/gmail/initiate', {
        token: orgBOnlyToken,
        headers: orgBHeaders,
        data: {},
      })
      expect(bOnlyInitBAfter.status()).toBe(200)
      const bOnlyInitBUrl = new URL((await readJsonSafe<{ authorizeUrl?: string }>(bOnlyInitBAfter))!.authorizeUrl!)
      expect(bOnlyInitBUrl.searchParams.get('client_id')).toBe(orgBClientId)
    } finally {
      await deleteUserIfExists(request, superadminToken, orgBOnlyUserId)
      await deleteUserIfExists(request, superadminToken, multiOrgUserId)
      await deleteRoleIfExists(request, superadminToken, orgBOnlyRoleId)
      await deleteRoleIfExists(request, superadminToken, multiOrgRoleId)
      await deleteOrganizationIfExists(request, superadminToken, orgBId)
      await deleteOrganizationIfExists(request, superadminToken, orgAId)
    }
  })
})
