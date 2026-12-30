import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import {
  apiRequest,
  getAuthToken,
  withCredentialIsolatedRequest,
} from '@open-mercato/core/helpers/integration/api'
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { expectId, getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

test.describe('TC-SSO-13899: SSO admin routes isolate home org A from role limited to org B', () => {
  test('never reads, modifies, or deletes org A SSO config or SCIM tokens when actor home is A and role is limited to B', async ({ request }) => {
    test.setTimeout(150_000)

    const superadminToken = await getAuthToken(request, 'superadmin')
    const { tenantId } = getTokenScope(superadminToken)
    expect(tenantId).toBeTruthy()
    const stamp = randomUUID().slice(0, 8)
    const orgCookie = (orgId: string) => ({ Cookie: `om_selected_org=${orgId}` })

    const orgIds: string[] = []
    const roleIds: string[] = []
    const userIds: string[] = []
    const configIds: string[] = []
    const tokenIds: string[] = []

    const createConfig = async (orgId: string, label: string): Promise<string> => {
      const response = await apiRequest(request, 'POST', `/api/sso/config?organizationId=${encodeURIComponent(orgId)}&tenantId=${encodeURIComponent(tenantId)}`, {
        token: superadminToken,
        data: {
          name: `QA SSO 13899 ${label} ${stamp}`,
          organizationId: orgId,
          tenantId,
          protocol: 'oidc',
          issuer: `https://idp-${label.toLowerCase()}-${stamp}.example.com`,
          clientId: `client-${label.toLowerCase()}-${stamp}`,
          clientSecret: `secret-${randomUUID()}`,
          jitEnabled: false,
          autoLinkByEmail: true,
        },
      })
      expect(response.status(), `create SSO config in org ${label}`).toBe(201)
      const id = expectId((await readJsonSafe<{ id?: string }>(response))?.id, `SSO config id (${label})`)
      configIds.push(id)
      return id
    }

    const createScimToken = async (orgId: string, ssoConfigId: string, label: string): Promise<string> => {
      const response = await apiRequest(request, 'POST', `/api/sso/scim/tokens?organizationId=${encodeURIComponent(orgId)}&tenantId=${encodeURIComponent(tenantId)}`, {
        token: superadminToken,
        data: {
          ssoConfigId,
          name: `QA SCIM 13899 ${label} ${stamp}`,
        },
      })
      expect(response.status(), `create SCIM token in org ${label}`).toBe(201)
      const id = expectId((await readJsonSafe<{ id?: string }>(response))?.id, `SCIM token id (${label})`)
      tokenIds.push(id)
      return id
    }

    try {
      const orgA = await createOrganizationFixture(request, superadminToken, {
        tenantId,
        name: `QA SSO 13899 Org A ${stamp}`,
      })
      orgIds.push(orgA)

      const orgB = await createOrganizationFixture(request, superadminToken, {
        tenantId,
        name: `QA SSO 13899 Org B ${stamp}`,
      })
      orgIds.push(orgB)

      const configAId = await createConfig(orgA, 'A')
      const configBId = await createConfig(orgB, 'B')
      const tokenAId = await createScimToken(orgA, configAId, 'A')
      const tokenBId = await createScimToken(orgB, configBId, 'B')

      // Seed a real SCIM provisioning log row under org A so the empty read proves org filtering.
      await withClient(async (client) => {
        await client.query(
          `insert into scim_provisioning_log (id, tenant_id, organization_id, sso_config_id, operation, resource_type, response_status, created_at)
           values ($1, $2, $3, $4, 'create', 'User', 201, now())`,
          [randomUUID(), tenantId, orgA, configAId],
        )
      })

      const roleId = await createRoleFixture(request, superadminToken, {
        tenantId,
        name: `qa-sso-13899-orgb-${stamp}`,
      })
      roleIds.push(roleId)
      await setRoleAclFeatures(request, superadminToken, {
        roleId,
        features: ['sso.config.view', 'sso.config.manage', 'sso.scim.manage'],
        organizations: [orgB],
      })

      const email = `qa-sso-13899-${stamp}@example.com`
      const password = `Qa1!${randomUUID()}`
      const userId = await createUserFixture(request, superadminToken, {
        email,
        password,
        organizationId: orgA,
        roles: [roleId],
      })
      userIds.push(userId)

      const actorToken = await withCredentialIsolatedRequest((login) => getAuthToken(login, email, password))

      for (const [label, headers] of [
        ['with org B selected', orgCookie(orgB)],
        ['with no org cookie selected', undefined],
      ] as const) {
        const listRes = await apiRequest(request, 'GET', '/api/sso/config', { token: actorToken, headers })
        expect(listRes.status(), `GET /api/sso/config ${label}`).toBe(200)
        const listBody = await readJsonSafe<{ items?: Array<{ id: string }> }>(listRes)
        const ids = (listBody?.items ?? []).map((item) => item.id)
        expect(ids, `should list org B config (${label})`).toContain(configBId)
        expect(ids, `must never list home org A config (${label})`).not.toContain(configAId)

        const deleteConfigARes = await apiRequest(request, 'DELETE', `/api/sso/config/${configAId}`, {
          token: actorToken,
          headers,
        })
        if (headers) {
          expect(deleteConfigARes.status(), `DELETE org A config must return 404 (${label})`).toBe(404)
        } else {
          expect([404, 409], `DELETE org A config must be denied (${label})`).toContain(deleteConfigARes.status())
        }

        const revokeTokenARes = await apiRequest(request, 'DELETE', `/api/sso/scim/tokens/${tokenAId}`, {
          token: actorToken,
          headers,
        })
        if (headers) {
          expect(revokeTokenARes.status(), `DELETE org A SCIM token must return 404 (${label})`).toBe(404)
        } else {
          expect([404, 409], `DELETE org A SCIM token must be denied (${label})`).toContain(revokeTokenARes.status())
        }

        const scimLogsARes = await apiRequest(
          request,
          'GET',
          `/api/sso/scim/logs?ssoConfigId=${encodeURIComponent(configAId)}`,
          { token: actorToken, headers },
        )
        expect(scimLogsARes.status(), `GET org A SCIM logs (${label})`).toBe(200)
        const logsBody = await readJsonSafe<{ items?: unknown[] }>(scimLogsARes)
        expect(logsBody?.items ?? []).toEqual([])
      }

      // Selecting unauthorized home org A must be rejected (403 outsideScope or 422 selectionRejected).
      const rejectedList = await apiRequest(request, 'GET', '/api/sso/config', {
        token: actorToken,
        headers: orgCookie(orgA),
      })
      expect([403, 422], 'selecting unauthorized home org A must be rejected').toContain(rejectedList.status())

      // Positive control: actor can revoke org B's SCIM token and delete org B's SSO config.
      const revokeTokenBRes = await apiRequest(request, 'DELETE', `/api/sso/scim/tokens/${tokenBId}`, {
        token: actorToken,
        headers: orgCookie(orgB),
      })
      expect(revokeTokenBRes.status(), 'actor should revoke org B SCIM token').toBe(200)

      const deleteConfigBRes = await apiRequest(request, 'DELETE', `/api/sso/config/${configBId}`, {
        token: actorToken,
        headers: orgCookie(orgB),
      })
      expect(deleteConfigBRes.status(), 'actor should delete org B SSO config').toBe(200)

      // Verify org A's config and SCIM token survived untouched.
      const verifyARes = await apiRequest(
        request,
        'GET',
        `/api/sso/config/${configAId}?organizationId=${encodeURIComponent(orgA)}&tenantId=${encodeURIComponent(tenantId)}`,
        { token: superadminToken },
      )
      expect(verifyARes.status(), 'org A SSO config must remain intact').toBe(200)
      const verifyABody = await readJsonSafe<{ hasActiveScimTokens?: boolean }>(verifyARes)
      expect(verifyABody?.hasActiveScimTokens, 'org A SCIM token must remain active').toBe(true)
    } finally {
      for (const tokenId of [...tokenIds].reverse()) {
        await apiRequest(request, 'DELETE', `/api/sso/scim/tokens/${tokenId}`, { token: superadminToken }).catch(() => undefined)
      }
      for (const configId of [...configIds].reverse()) {
        await apiRequest(request, 'POST', `/api/sso/config/${configId}/activate`, {
          token: superadminToken,
          data: { active: false },
        }).catch(() => undefined)
        await apiRequest(request, 'DELETE', `/api/sso/config/${configId}`, { token: superadminToken }).catch(() => undefined)
      }
      for (const userId of [...userIds].reverse()) {
        await deleteUserIfExists(request, superadminToken, userId)
      }
      for (const roleId of [...roleIds].reverse()) {
        await deleteRoleIfExists(request, superadminToken, roleId)
      }
      for (const orgId of [...orgIds].reverse()) {
        await deleteOrganizationIfExists(request, superadminToken, orgId)
      }
      if (configIds.length > 0 && orgIds.length > 0) {
        await withClient(async (client) => {
          for (const table of ['sso_role_grants', 'sso_user_deactivations', 'scim_provisioning_log', 'sso_identities', 'scim_tokens']) {
            await client.query(
              `delete from ${table} where sso_config_id = any($1::uuid[]) and tenant_id = $2`,
              [configIds, tenantId],
            )
          }
          await client.query(
            'delete from sso_configs where id = any($1::uuid[]) and tenant_id = $2',
            [configIds, tenantId],
          )
        }).catch(() => undefined)
      }
    }
  })
})
