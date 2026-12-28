import { randomBytes, randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = { dependsOnModules: ['auth', 'directory', 'customer_accounts'] }

test('TC-CACC-14620: admin users-invite and demo-accounts scope to the authorized selected organization', async ({ request }) => {
  const superadminToken = await getAuthToken(request, 'superadmin')
  const { tenantId } = getTokenContext(superadminToken)
  expectId(tenantId, 'superadmin token should carry a tenant')

  const suffix = randomUUID()
  const organizations: string[] = []
  const customerRoles: Array<{ id: string; organizationId: string }> = []
  const staffRoles: string[] = []
  const staffUsers: string[] = []
  const createdInvitations: Array<{ id: string; organizationId: string }> = []

  const select = (organizationId: string) => ({
    Cookie: `om_selected_tenant=${encodeURIComponent(tenantId)}; om_selected_org=${encodeURIComponent(organizationId)}`,
  })

  try {
    const homeOrgId = await createOrganizationFixture(request, superadminToken, {
      name: `QA CACC 14620 Home ${suffix}`,
      tenantId,
    })
    organizations.push(homeOrgId)
    const otherOrgId = await createOrganizationFixture(request, superadminToken, {
      name: `QA CACC 14620 Other ${suffix}`,
      tenantId,
    })
    organizations.push(otherOrgId)
    const outsideOrgId = await createOrganizationFixture(request, superadminToken, {
      name: `QA CACC 14620 Outside ${suffix}`,
      tenantId,
    })
    organizations.push(outsideOrgId)

    const createActor = async (label: string, features: string[], allowedOrgs: string[]) => {
      const roleId = await createRoleFixture(request, superadminToken, {
        name: `cacc-14620-${label}-${suffix}`,
        tenantId,
      })
      staffRoles.push(roleId)
      await setRoleAclFeatures(request, superadminToken, {
        roleId,
        features,
        organizations: allowedOrgs,
      })

      const email = `cacc-14620-${label}-${suffix}@example.com`
      const password = `Fixture-${randomBytes(20).toString('hex')}-Aa1!`
      const userId = await createUserFixture(request, superadminToken, {
        email,
        password,
        organizationId: homeOrgId,
        roles: [roleId],
      })
      staffUsers.push(userId)
      return withCredentialIsolatedRequest((isolated) => getAuthToken(isolated, email, password))
    }

    // Actor has customer_accounts invite/view ONLY in otherOrgId (not homeOrgId).
    const otherOrgOnlyToken = await createActor(
      'other-only',
      ['customer_accounts.view', 'customer_accounts.invite'],
      [otherOrgId],
    )
    expect(getTokenContext(otherOrgOnlyToken)).toEqual({ tenantId, organizationId: homeOrgId })

    const createCustomerRole = async (organizationId: string, label: string) => {
      const response = await apiRequest(request, 'POST', '/api/customer_accounts/admin/roles', {
        token: superadminToken,
        headers: select(organizationId),
        data: { name: `Role ${label} ${suffix}`, slug: `cacc-14620-${label}-${suffix}`, customerAssignable: true },
      })
      expect(response.status(), `creating customer role in ${label} org should return 201`).toBe(201)
      const body = await readJsonSafe<{ role?: { id?: string } }>(response)
      const id = expectId(body?.role?.id, 'Customer role fixture must have an id')
      customerRoles.push({ id, organizationId })
      return id
    }

    const homeRoleId = await createCustomerRole(homeOrgId, 'home')
    const otherRoleId = await createCustomerRole(otherOrgId, 'other')

    // Seed a pending invitation in homeOrgId using superadmin.
    const homeInviteEmail = `cacc-14620-home-invite-${suffix}@example.com`
    const homeInviteRes = await apiRequest(request, 'POST', '/api/customer_accounts/admin/users-invite', {
      token: superadminToken,
      headers: select(homeOrgId),
      data: { email: homeInviteEmail, roleIds: [homeRoleId], displayName: 'Home Invite' },
    })
    expect(homeInviteRes.status()).toBe(201)
    const homeInviteBody = await readJsonSafe<{ invitation?: { id?: string } }>(homeInviteRes)
    const homeInvitationId = expectId(homeInviteBody?.invitation?.id, 'home invitation id')
    createdInvitations.push({ id: homeInvitationId, organizationId: homeOrgId })

    // Selecting otherOrgId creates an invitation scoped to otherOrgId.
    const otherInviteEmail = `cacc-14620-other-invite-${suffix}@example.com`
    const otherInviteRes = await apiRequest(request, 'POST', '/api/customer_accounts/admin/users-invite', {
      token: otherOrgOnlyToken,
      headers: select(otherOrgId),
      data: { email: otherInviteEmail, roleIds: [otherRoleId], displayName: 'Other Invite' },
    })
    expect(otherInviteRes.status()).toBe(201)
    const otherInviteBody = await readJsonSafe<{ invitation?: { id?: string } }>(otherInviteRes)
    const otherInvitationId = expectId(otherInviteBody?.invitation?.id, 'other invitation id')
    createdInvitations.push({ id: otherInvitationId, organizationId: otherOrgId })

    // Superadmin selecting otherOrgId sees otherOrgId's invitation and NOT homeOrgId's invitation.
    const superadminOtherList = await apiRequest(request, 'GET', '/api/customer_accounts/admin/users-invite?pageSize=50', {
      token: superadminToken,
      headers: select(otherOrgId),
    })
    expect(superadminOtherList.status()).toBe(200)
    const superadminOtherBody = await readJsonSafe<{ items?: Array<{ email?: string }> }>(superadminOtherList)
    const superadminOtherEmails = (superadminOtherBody?.items ?? []).map((item) => item.email)
    expect(superadminOtherEmails).toContain(otherInviteEmail)
    expect(superadminOtherEmails).not.toContain(homeInviteEmail)

    // Selecting otherOrgId lists ONLY otherOrgId invitations (never homeOrgId invitations).
    const listOtherRes = await apiRequest(request, 'GET', '/api/customer_accounts/admin/users-invite?pageSize=50', {
      token: otherOrgOnlyToken,
      headers: select(otherOrgId),
    })
    expect(listOtherRes.status()).toBe(200)
    const listOtherBody = await readJsonSafe<{ items?: Array<{ id?: string; email?: string }> }>(listOtherRes)
    const listedOtherEmails = (listOtherBody?.items ?? []).map((item) => item.email)
    expect(listedOtherEmails).toContain(otherInviteEmail)
    expect(listedOtherEmails).not.toContain(homeInviteEmail)

    // Selecting homeOrgId or outsideOrgId fails closed (403/422) on GET, POST, DELETE users-invite and GET demo-accounts.
    for (const targetOrgId of [homeOrgId, outsideOrgId]) {
      for (const [method, path, data] of [
        ['GET', '/api/customer_accounts/admin/users-invite', undefined],
        ['POST', '/api/customer_accounts/admin/users-invite', { email: `denied-${suffix}@example.com`, roleIds: [otherRoleId] }],
        ['DELETE', `/api/customer_accounts/admin/users-invite?id=${homeInvitationId}`, undefined],
        ['GET', '/api/customer_accounts/admin/demo-accounts', undefined],
      ] as const) {
        const res = await apiRequest(request, method, path, {
          token: otherOrgOnlyToken,
          headers: select(targetOrgId),
          ...(data ? { data } : {}),
        })
        expect([403, 422], `${method} ${path} with unauthorized org ${targetOrgId} must fail closed`).toContain(res.status())
      }
    }

    // Selecting otherOrgId on DELETE cannot cancel homeOrgId's invitation, but CAN cancel otherOrgId's invitation.
    const cancelHomeViaOtherRes = await apiRequest(request, 'DELETE', `/api/customer_accounts/admin/users-invite?id=${homeInvitationId}`, {
      token: otherOrgOnlyToken,
      headers: select(otherOrgId),
    })
    expect(cancelHomeViaOtherRes.status()).toBe(200)

    const verifyHomeStillPending = await apiRequest(
      request,
      'GET',
      `/api/customer_accounts/admin/users-invite?email=${encodeURIComponent(homeInviteEmail)}`,
      { token: superadminToken, headers: select(homeOrgId) },
    )
    expect(verifyHomeStillPending.status()).toBe(200)
    const verifyHomeBody = await readJsonSafe<{ items?: Array<{ id?: string }> }>(verifyHomeStillPending)
    expect((verifyHomeBody?.items ?? []).some((item) => item.id === homeInvitationId)).toBe(true)

    const cancelOtherRes = await apiRequest(request, 'DELETE', `/api/customer_accounts/admin/users-invite?id=${otherInvitationId}`, {
      token: otherOrgOnlyToken,
      headers: select(otherOrgId),
    })
    expect(cancelOtherRes.status()).toBe(200)

    const verifyOtherCancelled = await apiRequest(
      request,
      'GET',
      `/api/customer_accounts/admin/users-invite?email=${encodeURIComponent(otherInviteEmail)}`,
      { token: otherOrgOnlyToken, headers: select(otherOrgId) },
    )
    expect(verifyOtherCancelled.status()).toBe(200)
    const verifyOtherBody = await readJsonSafe<{ items?: Array<{ id?: string }> }>(verifyOtherCancelled)
    expect((verifyOtherBody?.items ?? []).some((item) => item.id === otherInvitationId)).toBe(false)

    // Selecting otherOrgId on GET /demo-accounts succeeds with 200 scoped to otherOrgId.
    const demoOtherRes = await apiRequest(request, 'GET', '/api/customer_accounts/admin/demo-accounts', {
      token: otherOrgOnlyToken,
      headers: select(otherOrgId),
    })
    expect(demoOtherRes.status()).toBe(200)
    const demoOtherBody = await readJsonSafe<{ ok?: boolean; items?: unknown[] }>(demoOtherRes)
    expect(demoOtherBody?.ok).toBe(true)
    expect(Array.isArray(demoOtherBody?.items)).toBe(true)
  } finally {
    for (const { id, organizationId } of createdInvitations.reverse()) {
      await apiRequest(request, 'DELETE', `/api/customer_accounts/admin/users-invite?id=${id}`, {
        token: superadminToken,
        headers: select(organizationId),
      }).catch(() => undefined)
    }
    for (const { id, organizationId } of customerRoles.reverse()) {
      await apiRequest(request, 'DELETE', `/api/customer_accounts/admin/roles/${id}`, {
        token: superadminToken,
        headers: select(organizationId),
      }).catch(() => undefined)
    }
    for (const id of staffUsers.reverse()) await deleteUserIfExists(request, superadminToken, id)
    for (const id of staffRoles.reverse()) await deleteRoleIfExists(request, superadminToken, id)
    for (const organizationId of organizations.reverse()) {
      await deleteOrganizationIfExists(request, superadminToken, organizationId)
    }
  }
})
