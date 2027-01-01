import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import {
  apiRequestWithSelectedOrg,
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import {
  isolatedAppInstanceUnavailableReason,
  startIsolatedAppInstance,
  type IsolatedAppInstance,
} from '@open-mercato/core/helpers/integration/appInstance'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = {
  dependsOnModules: ['auth', 'directory', 'api_keys', 'sales'],
}

const RESEND_INVITE_PATH = '/api/auth/users/resend-invite'
const LOGIN_TOKENS_PATH = '/api/auth/login-tokens'
const ALL_ORGS = '__all__'
const unavailableReason = isolatedAppInstanceUnavailableReason()

async function createTenantWideApiKey(
  request: APIRequestContext,
  superadminToken: string,
  name: string,
  roles: string[],
): Promise<{ id: string; secret: string }> {
  const response = await apiRequestWithSelectedOrg(request, 'POST', '/api/api_keys/keys', {
    token: superadminToken,
    selectedOrgId: ALL_ORGS,
    data: { name, roles, organizationId: null },
  })
  expect(response.ok(), `creating tenant-wide API key ${name} should succeed (got ${response.status()})`).toBeTruthy()
  const body = await readJsonSafe<{ id?: string; secret?: string }>(response)
  expect(typeof body?.secret === 'string' && body.secret.length > 0, `API key ${name} response should include secret`).toBeTruthy()
  return {
    id: expectId(body?.id, `API key ${name} response should include id`),
    secret: body!.secret!,
  }
}

test.describe('TC-AUTH-LOGIN-TOKENS-RESEND-INVITE-ORG-SCOPE: authorized org scope enforcement', () => {
  test('POST /api/auth/users/resend-invite enforces authorized organization scope and fails closed on empty/rejected scope', async ({
    request,
  }) => {
    test.slow()
    const superadmin = await getAuthToken(request, 'superadmin')
    const { tenantId } = getTokenContext(superadmin)
    const suffix = randomUUID().slice(0, 8)
    const password = `InviteScope!9-${suffix}`

    const organizations: string[] = []
    const roles: string[] = []
    const users: string[] = []

    const createOrg = async (label: string) => {
      const id = await createOrganizationFixture(request, superadmin, {
        tenantId,
        name: `QA ResendScope ${label} ${suffix}`,
      })
      organizations.push(id)
      return id
    }
    const createRole = async (label: string, features: string[], scope: string[] | null) => {
      const roleId = await createRoleFixture(request, superadmin, {
        tenantId,
        name: `qa-resend-scope-${label}-${suffix}`,
      })
      roles.push(roleId)
      await setRoleAclFeatures(request, superadmin, { roleId, features, organizations: scope })
      return roleId
    }
    const createInvitedUser = async (label: string, organizationId: string) => {
      const res = await apiRequest(request, 'POST', '/api/auth/users', {
        token: superadmin,
        data: {
          email: `qa-resend-target-${label}-${suffix}@example.test`,
          organizationId,
          roles: [],
          sendInviteEmail: true,
        },
      })
      expect(res.status(), `creating invited user ${label} should return 201`).toBe(201)
      const id = expectId((await readJsonSafe<{ id?: string }>(res))?.id, `invited user ${label} id`)
      users.push(id)
      return id
    }
    const createActor = async (label: string, organizationId: string, assignedRoles: string[]) => {
      const email = `qa-resend-actor-${label}-${suffix}@example.test`
      const id = await createUserFixture(request, superadmin, {
        email,
        password,
        organizationId,
        roles: assignedRoles,
      })
      users.push(id)
      const token = await withCredentialIsolatedRequest((isolated) => getAuthToken(isolated, email, password))
      return { id, email, token }
    }

    try {
      const orgA = await createOrg('OrgA')
      const orgB = await createOrg('OrgB')
      const orgC = await createOrg('OrgC')

      const invitedOrgA = await createInvitedUser('orga', orgA)
      const invitedOrgB = await createInvitedUser('orgb', orgB)
      const invitedOrgC = await createInvitedUser('orgc', orgC)

      // Role 1: home org A only — holds unrelated feature, NO auth.users.create
      const homeOrgARole = await createRole('home-orga', ['sales.orders.view'], [orgA])
      // Role 2: org B only — holds auth.users.create
      const orgBInviteRole = await createRole('orgb-invite', ['auth.users.create'], [orgB])
      // Role 3: multi-org A + B — holds auth.users.create
      const multiOrgInviteRole = await createRole('multi-org-invite', ['auth.users.create'], [orgA, orgB])
      // Role 4: empty org allowlist (deny-all) — holds auth.users.create in zero orgs
      const emptyOrgInviteRole = await createRole('empty-org-invite', ['auth.users.create'], [])
      // Role 5: tenant-wide — holds auth.users.create across all organizations
      const tenantWideInviteRole = await createRole('tenant-wide-invite', ['auth.users.create'], null)

      const splitActor = await createActor('split', orgA, [homeOrgARole, orgBInviteRole])
      const orgBOnlyActor = await createActor('orgb-only', orgA, [orgBInviteRole])
      const multiOrgActor = await createActor('multi-org', orgA, [multiOrgInviteRole])
      const emptyScopeActor = await createActor('empty-scope', orgA, [emptyOrgInviteRole])
      const tenantWideActor = await createActor('tenant-wide', orgA, [tenantWideInviteRole])

      // 1. Split actor selecting org B can resend to org B, but cannot target home org A or org C.
      const splitOrgB = await apiRequestWithSelectedOrg(request, 'POST', RESEND_INVITE_PATH, {
        token: splitActor.token,
        selectedOrgId: orgB,
        data: { id: invitedOrgB },
      })
      expect(splitOrgB.status(), 'split actor selecting org B should resend to org B user').toBe(200)

      const splitTargetHomeOrgA = await apiRequestWithSelectedOrg(request, 'POST', RESEND_INVITE_PATH, {
        token: splitActor.token,
        selectedOrgId: orgB,
        data: { id: invitedOrgA },
      })
      expect(splitTargetHomeOrgA.status(), 'split actor selecting org B must not resend to home org A user').toBe(403)

      const splitTargetOrgC = await apiRequestWithSelectedOrg(request, 'POST', RESEND_INVITE_PATH, {
        token: splitActor.token,
        selectedOrgId: orgB,
        data: { id: invitedOrgC },
      })
      expect(splitTargetOrgC.status(), 'split actor selecting org B must not resend to org C user').toBe(403)

      // 2. Split actor selecting home org A (no auth.users.create there) is refused even for org B target.
      const splitHomeOrgSelected = await apiRequestWithSelectedOrg(request, 'POST', RESEND_INVITE_PATH, {
        token: splitActor.token,
        selectedOrgId: orgA,
        data: { id: invitedOrgB },
      })
      expect(splitHomeOrgSelected.status(), 'split actor selecting home org A must be denied').toBe(403)

      // 3. Org-B-only actor (home org A) without cookie resolves first allowed org B: allowed for org B, denied for home org A.
      const orgBOnlyNoCookieOk = await apiRequest(request, 'POST', RESEND_INVITE_PATH, {
        token: orgBOnlyActor.token,
        data: { id: invitedOrgB },
      })
      expect(orgBOnlyNoCookieOk.status(), 'org-B-only actor without cookie should resend to org B user').toBe(200)

      const orgBOnlyNoCookieHomeDenied = await apiRequest(request, 'POST', RESEND_INVITE_PATH, {
        token: orgBOnlyActor.token,
        data: { id: invitedOrgA },
      })
      expect(orgBOnlyNoCookieHomeDenied.status(), 'org-B-only actor must not resend to raw home org A user').toBe(403)

      // 4. Org-B-only actor selecting unauthorized org C or unauthorized home org A fails closed (422 organization_selection_invalid).
      const orgBOnlyRejectedOrgC = await apiRequestWithSelectedOrg(request, 'POST', RESEND_INVITE_PATH, {
        token: orgBOnlyActor.token,
        selectedOrgId: orgC,
        data: { id: invitedOrgB },
      })
      expect(orgBOnlyRejectedOrgC.status(), 'selecting unauthorized org C must fail closed with 422').toBe(422)
      expect(await readJsonSafe(orgBOnlyRejectedOrgC)).toMatchObject({ code: 'organization_selection_invalid' })

      const orgBOnlyRejectedHomeOrgA = await apiRequestWithSelectedOrg(request, 'POST', RESEND_INVITE_PATH, {
        token: orgBOnlyActor.token,
        selectedOrgId: orgA,
        data: { id: invitedOrgB },
      })
      expect(orgBOnlyRejectedHomeOrgA.status(), 'selecting unauthorized home org A must fail closed with 422').toBe(422)
      expect(await readJsonSafe(orgBOnlyRejectedHomeOrgA)).toMatchObject({ code: 'organization_selection_invalid' })

      // 5. Explicitly empty organization scope fails closed with 403.
      const emptyScopeAttempt = await apiRequest(request, 'POST', RESEND_INVITE_PATH, {
        token: emptyScopeActor.token,
        data: { id: invitedOrgA },
      })
      expect(emptyScopeAttempt.status(), 'actor with empty org allowlist must be denied with 403').toBe(403)

      // 6. Multi-org admin (org A + org B) succeeds across allowed orgs, fails on org C, and fails closed on unauthorized org C selection.
      const multiOrgOkA = await apiRequestWithSelectedOrg(request, 'POST', RESEND_INVITE_PATH, {
        token: multiOrgActor.token,
        selectedOrgId: orgB,
        data: { id: invitedOrgA },
      })
      expect(multiOrgOkA.status(), 'multi-org admin should retain access to allowed org A').toBe(200)

      const multiOrgDeniedC = await apiRequestWithSelectedOrg(request, 'POST', RESEND_INVITE_PATH, {
        token: multiOrgActor.token,
        selectedOrgId: orgB,
        data: { id: invitedOrgC },
      })
      expect(multiOrgDeniedC.status(), 'multi-org admin must be denied for out-of-scope org C').toBe(403)

      const multiOrgRejectedC = await apiRequestWithSelectedOrg(request, 'POST', RESEND_INVITE_PATH, {
        token: multiOrgActor.token,
        selectedOrgId: orgC,
        data: { id: invitedOrgB },
      })
      expect(multiOrgRejectedC.status(), 'multi-org admin selecting unauthorized org C must fail closed with 422').toBe(422)
      expect(await readJsonSafe(multiOrgRejectedC)).toMatchObject({ code: 'organization_selection_invalid' })

      // 7. Tenant-wide admin and superadmin keep legitimate access across tenant orgs.
      const tenantWideOk = await apiRequest(request, 'POST', RESEND_INVITE_PATH, {
        token: tenantWideActor.token,
        data: { id: invitedOrgC },
      })
      expect(tenantWideOk.status(), 'tenant-wide admin should resend to any same-tenant org').toBe(200)

      const superadminAllOrgsOk = await apiRequestWithSelectedOrg(request, 'POST', RESEND_INVITE_PATH, {
        token: superadmin,
        selectedOrgId: ALL_ORGS,
        data: { id: invitedOrgB },
      })
      expect(superadminAllOrgsOk.status(), 'superadmin under __all__ should resend invite').toBe(200)
    } finally {
      for (const id of users.reverse()) await deleteUserIfExists(request, superadmin, id)
      for (const id of roles.reverse()) await deleteRoleIfExists(request, superadmin, id)
      for (const id of organizations.reverse()) await deleteOrganizationIfExists(request, superadmin, id)
    }
  })

  test.describe('POST /api/auth/login-tokens with OM_LOGIN_TOKENS_ENABLED', () => {
    test.skip(unavailableReason !== null, `Dedicated app instance ${unavailableReason}`)

    let instance: IsolatedAppInstance | null = null
    const baseUrl = (): string => {
      if (!instance) throw new Error('[internal] login-token app instance is not running')
      return instance.baseUrl
    }

    test.beforeAll(async () => {
      test.setTimeout(240_000)
      instance = await startIsolatedAppInstance({ env: { OM_LOGIN_TOKENS_ENABLED: 'true' } })
    })

    test.afterAll(async () => {
      await instance?.stop()
    })

    test('enforces authorized organization scope and explicit grant isolation on POST /api/auth/login-tokens', async ({
      request,
    }) => {
      test.setTimeout(120_000)
      const superadmin = await getAuthToken(request, 'superadmin')
      const { tenantId } = getTokenContext(superadmin)
      const suffix = randomUUID().slice(0, 8)
      const password = `LtScope!9-${suffix}`

      const organizations: string[] = []
      const roles: string[] = []
      const users: string[] = []
      const apiKeys: string[] = []

      const createOrg = async (label: string) => {
        const id = await createOrganizationFixture(request, superadmin, {
          tenantId,
          name: `QA LtScope ${label} ${suffix}`,
        })
        organizations.push(id)
        return id
      }
      const createRole = async (label: string, features: string[], scope: string[] | null) => {
        const roleId = await createRoleFixture(request, superadmin, {
          tenantId,
          name: `qa-lt-scope-${label}-${suffix}`,
        })
        roles.push(roleId)
        await setRoleAclFeatures(request, superadmin, { roleId, features, organizations: scope })
        return roleId
      }
      const createTargetUser = async (label: string, organizationId: string) => {
        const id = await createUserFixture(request, superadmin, {
          email: `qa-lt-scope-${label}-${suffix}@example.test`,
          password,
          organizationId,
          roles: ['employee'],
        })
        users.push(id)
        return id
      }
      const issueWithKey = async (
        apiKeySecret: string,
        data: Record<string, unknown>,
        selectedOrgId?: string,
      ) => withCredentialIsolatedRequest(async (isolated) => {
        const res = await isolated.post(`${baseUrl()}${LOGIN_TOKENS_PATH}`, {
          headers: {
            'X-Api-Key': apiKeySecret,
            'Content-Type': 'application/json',
            ...(selectedOrgId ? { Cookie: `om_selected_org=${encodeURIComponent(selectedOrgId)}` } : {}),
          },
          data,
        })
        return {
          status: res.status(),
          body: await readJsonSafe<Record<string, unknown>>(res),
        }
      })

      try {
        const orgA = await createOrg('OrgA')
        const orgB = await createOrg('OrgB')
        const orgC = await createOrg('OrgC')

        const userOrgA = await createTargetUser('orga', orgA)
        const userOrgB = await createTargetUser('orgb', orgB)
        const userOrgC = await createTargetUser('orgc', orgC)

        // Role 1: org A has wildcard auth.* ONLY (no explicit auth.login_tokens.issue)
        const orgAWildcardRole = await createRole('orga-wildcard', ['auth.*'], [orgA])
        // Role 2: org B has explicit auth.login_tokens.issue
        const orgBExplicitRole = await createRole('orgb-explicit', ['auth.login_tokens.issue'], [orgB])
        // Role 3: empty org allowlist (deny-all)
        const emptyScopeRole = await createRole('empty-scope', ['auth.login_tokens.issue'], [])

        const splitKey = await createTenantWideApiKey(
          request,
          superadmin,
          `QA LtScope Split Key ${suffix}`,
          [orgAWildcardRole, orgBExplicitRole],
        )
        apiKeys.push(splitKey.id)

        const emptyScopeKey = await createTenantWideApiKey(
          request,
          superadmin,
          `QA LtScope Empty Key ${suffix}`,
          [emptyScopeRole],
        )
        apiKeys.push(emptyScopeKey.id)

        // 1. Split key selecting org B succeeds for org B target, fails for org A (wildcard only) and org C (out of scope).
        const selectedOrgBOk = await issueWithKey(splitKey.secret, { userId: userOrgB, redirect: '/backend' }, orgB)
        expect(selectedOrgBOk.status, 'split key selecting org B should issue token for org B user').toBe(201)

        const selectedOrgBTargetA = await issueWithKey(splitKey.secret, { userId: userOrgA, redirect: '/backend' }, orgB)
        expect(selectedOrgBTargetA.status, 'split key must not issue token for wildcard-only org A user').toBe(403)

        const selectedOrgBTargetC = await issueWithKey(splitKey.secret, { userId: userOrgC, redirect: '/backend' }, orgB)
        expect([403, 404], 'split key must not issue token for out-of-scope org C user').toContain(selectedOrgBTargetC.status)

        // 2. Split key selecting org A (wildcard-only org) is refused with 403 even when targeting org B user.
        const selectedOrgARefused = await issueWithKey(splitKey.secret, { userId: userOrgB, redirect: '/backend' }, orgA)
        expect(selectedOrgARefused.status, 'split key selecting wildcard-only org A must be refused with 403').toBe(403)

        // 3. Split key selecting unauthorized org C fails closed with 422 organization_selection_invalid.
        const selectedOrgCRejected = await issueWithKey(splitKey.secret, { userId: userOrgB, redirect: '/backend' }, orgC)
        expect(selectedOrgCRejected.status, 'selecting unauthorized org C must fail closed with 422').toBe(422)
        expect(selectedOrgCRejected.body).toMatchObject({ code: 'organization_selection_invalid' })

        // 4. Split key without selection cookie can issue for org B and is refused for org A and org C.
        const noCookieOrgBOk = await issueWithKey(splitKey.secret, { userId: userOrgB, redirect: '/backend' })
        expect(noCookieOrgBOk.status, 'multi-org key without cookie should issue token for org B user').toBe(201)

        const noCookieOrgARefused = await issueWithKey(splitKey.secret, { userId: userOrgA, redirect: '/backend' })
        expect(noCookieOrgARefused.status, 'multi-org key without cookie must refuse wildcard-only org A user').toBe(403)

        const noCookieOrgCRefused = await issueWithKey(splitKey.secret, { userId: userOrgC, redirect: '/backend' })
        expect([403, 404], 'multi-org key without cookie must refuse out-of-scope org C user').toContain(noCookieOrgCRefused.status)

        // 5. Empty-scope API key fails closed with 403.
        const emptyScopeRefused = await issueWithKey(emptyScopeKey.secret, { userId: userOrgB, redirect: '/backend' })
        expect(emptyScopeRefused.status, 'API key with empty org allowlist must be refused with 403').toBe(403)
      } finally {
        for (const id of apiKeys.reverse()) {
          await apiRequest(request, 'DELETE', `/api/api_keys/keys?id=${encodeURIComponent(id)}`, { token: superadmin }).catch(() => {})
        }
        for (const id of users.reverse()) await deleteUserIfExists(request, superadmin, id)
        for (const id of roles.reverse()) await deleteRoleIfExists(request, superadmin, id)
        for (const id of organizations.reverse()) await deleteOrganizationIfExists(request, superadmin, id)
      }
    })
  })
})
