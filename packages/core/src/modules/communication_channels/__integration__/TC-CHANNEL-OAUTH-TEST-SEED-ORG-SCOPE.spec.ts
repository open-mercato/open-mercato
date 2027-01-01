import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import {
  apiRequest,
  getAuthToken,
  withCredentialIsolatedRequest,
} from '@open-mercato/core/helpers/integration/api'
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
import { expectId, getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { isChannelSeedingAvailable } from '@open-mercato/core/helpers/integration/communicationChannelsFixtures'

export const integrationMeta = {
  dependsOnModules: ['auth', 'directory', 'communication_channels'],
}

const TEST_SEED_PATH = '/api/communication_channels/test-seed'
const OAUTH_STATUS_PATH = '/api/communication_channels/oauth/gmail/status'
const OAUTH_INITIATE_PATH = '/api/communication_channels/oauth/gmail/initiate'
const OAUTH_CALLBACK_PATH = '/api/communication_channels/oauth/gmail/callback'

async function deleteChannelInOrg(
  request: APIRequestContext,
  token: string | null,
  channelId: string | null,
  selectedOrgId: string | null,
): Promise<void> {
  if (!token || !channelId || !selectedOrgId) return
  await apiRequestWithSelectedOrg(
    request,
    'DELETE',
    `/api/communication_channels/channels/${encodeURIComponent(channelId)}`,
    { token, selectedOrgId },
  ).catch(() => undefined)
}

/**
 * Verify authorized organization scope enforcement across the `communication_channels`
 * OAuth (`status`, `initiate`, `callback`) and `test-seed` API routes:
 * 1. Cross-org selection: a user homed in Org A selecting Org B operates strictly in Org B
 *    (never falling back to raw `auth.orgId`).
 * 2. Rejected / unauthorized / nonexistent `om_selected_org` selections fail closed
 *    (`403` on OAuth status/initiate, `302` error redirect on OAuth callback, `422` on test-seed).
 * 3. Explicitly empty organization scopes (`organizations: []`) fail closed with `403`.
 * 4. Unrestricted callers operating under `om_selected_org=__all__` remain supported.
 */
test.describe('TC-CHANNEL-OAUTH-TEST-SEED-ORG-SCOPE: communication_channels oauth & test-seed org scope', () => {
  test.describe.configure({ timeout: 180_000 })

  test('enforces authorized organization scope across oauth status/initiate/callback and test-seed routes', async ({
    request,
  }) => {
    const suffix = randomUUID().slice(0, 8)
    const password = `QaValid1!${suffix}`
    const email = `qa-ch-org-scope-${suffix}@example.com`
    const roleName = `qa-ch-org-scope-${suffix}`
    const nonexistentOrgId = randomUUID()

    let adminToken: string | null = null
    let orgAId: string | null = null
    let orgBId: string | null = null
    let roleId: string | null = null
    let userId: string | null = null
    let userToken: string | null = null
    let orgBChannelId: string | null = null
    let pendingSeededInbound: { channelLinkId: string; messageId: string; conversationId: string } | null = null
    const setPendingSeededInbound = (
      next: { channelLinkId: string; messageId: string; conversationId: string } | null,
    ) => {
      pendingSeededInbound = next
    }

    try {
      adminToken = await getAuthToken(request, 'admin')
      const adminScope = getTokenScope(adminToken)

      orgAId = await createOrganizationFixture(request, adminToken, {
        name: `QA Channel Scope Org A ${suffix}`,
        tenantId: adminScope.tenantId,
      })
      orgBId = await createOrganizationFixture(request, adminToken, {
        name: `QA Channel Scope Org B ${suffix}`,
        tenantId: adminScope.tenantId,
      })
      roleId = await createRoleFixture(request, adminToken, {
        name: roleName,
        tenantId: adminScope.tenantId,
      })
      await setRoleAclFeatures(request, adminToken, {
        roleId,
        features: [
          'communication_channels.connect_user_channel',
          'communication_channels.view',
        ],
        organizations: [orgAId, orgBId],
      })
      userId = await createUserFixture(request, adminToken, {
        email,
        password,
        organizationId: orgAId,
        roles: [roleName],
        name: `QA Channel Scope User ${suffix}`,
      })
      userToken = await withCredentialIsolatedRequest((ctx) => getAuthToken(ctx, email, password))

      await withCredentialIsolatedRequest(async (userCtx) => {
        // 1. OAuth status: authorized selected org succeeds; unauthorized selection fails closed with 403.
        const statusOrgB = await apiRequestWithSelectedOrg(userCtx, 'GET', OAUTH_STATUS_PATH, {
          token: userToken!,
          selectedOrgId: orgBId!,
        })
        expect(statusOrgB.status(), 'OAuth status for permitted Org B should return 200').toBe(200)
        const statusOrgBBody = await readJsonSafe<{ configured?: boolean }>(statusOrgB)
        expect(typeof statusOrgBBody?.configured).toBe('boolean')

        const statusUnauthorized = await apiRequestWithSelectedOrg(userCtx, 'GET', OAUTH_STATUS_PATH, {
          token: userToken!,
          selectedOrgId: nonexistentOrgId,
        })
        expect(
          statusUnauthorized.status(),
          'OAuth status with unauthorized om_selected_org must fail closed with 403',
        ).toBe(403)

        // 2. OAuth initiate: permitted Org B passes org scope (200 or 409 oauth_client_not_configured);
        //    unauthorized om_selected_org fails closed with 403 organization_mismatch.
        const initiateOrgB = await apiRequestWithSelectedOrg(userCtx, 'POST', OAUTH_INITIATE_PATH, {
          token: userToken!,
          selectedOrgId: orgBId!,
          data: {},
        })
        expect(
          [200, 409],
          'OAuth initiate for permitted Org B should pass org scope validation (200 or 409)',
        ).toContain(initiateOrgB.status())

        const initiateUnauthorized = await apiRequestWithSelectedOrg(userCtx, 'POST', OAUTH_INITIATE_PATH, {
          token: userToken!,
          selectedOrgId: nonexistentOrgId,
          data: {},
        })
        expect(
          initiateUnauthorized.status(),
          'OAuth initiate with unauthorized om_selected_org must fail closed with 403',
        ).toBe(403)
        const initiateUnauthorizedBody = await readJsonSafe<{ code?: string }>(initiateUnauthorized)
        expect(initiateUnauthorizedBody?.code).toBe('organization_mismatch')

        // 3. OAuth callback: rejects invalid state cleanly via 302 flash error redirect.
        const callbackRes = await userCtx.fetch(
          `${OAUTH_CALLBACK_PATH}?code=test-code&state=invalid-state`,
          {
            method: 'GET',
            maxRedirects: 0,
            headers: {
              Authorization: `Bearer ${userToken!}`,
              Cookie: `om_selected_org=${nonexistentOrgId}`,
            },
          },
        )
        expect(callbackRes.status(), 'OAuth callback should redirect with flash error').toBe(302)
        const callbackLocation = callbackRes.headers()['location'] ?? ''
        expect(callbackLocation).toContain('oauth=error')

        // 4. Unrestricted admin/superadmin under All organizations (`__all__`) continues to succeed.
        const superadminToken = await withCredentialIsolatedRequest((ctx) =>
          getAuthToken(ctx, 'superadmin').catch(() => adminToken!),
        )
        const statusAllOrgs = await apiRequestWithSelectedOrg(userCtx, 'GET', OAUTH_STATUS_PATH, {
          token: superadminToken,
          selectedOrgId: '__all__',
        })
        expect(statusAllOrgs.status(), 'Unrestricted All organizations OAuth status should succeed').toBe(200)

        // 5. Restrict role to Org B only (revoking home Org A): home Org A selection fails closed.
        await setRoleAclFeatures(request, adminToken!, {
          roleId: roleId!,
          features: [
            'communication_channels.connect_user_channel',
            'communication_channels.view',
          ],
          organizations: [orgBId!],
        })

        const statusRevokedHomeOrg = await apiRequestWithSelectedOrg(userCtx, 'GET', OAUTH_STATUS_PATH, {
          token: userToken!,
          selectedOrgId: orgAId!,
        })
        expect(
          statusRevokedHomeOrg.status(),
          'OAuth status selecting revoked home Org A must fail closed with 403',
        ).toBe(403)

        const initiateRevokedHomeOrg = await apiRequestWithSelectedOrg(userCtx, 'POST', OAUTH_INITIATE_PATH, {
          token: userToken!,
          selectedOrgId: orgAId!,
          data: {},
        })
        expect(
          initiateRevokedHomeOrg.status(),
          'OAuth initiate selecting revoked home Org A must fail closed with 403',
        ).toBe(403)

        const statusAllowedOrgB = await apiRequestWithSelectedOrg(userCtx, 'GET', OAUTH_STATUS_PATH, {
          token: userToken!,
          selectedOrgId: orgBId!,
        })
        expect(statusAllowedOrgB.status(), 'OAuth status for allowed Org B should still return 200').toBe(200)

        // 6. Test-seed route checks (when OM_ENABLE_TEST_CHANNEL_SEEDING is enabled).
        const seedingAvailable = await isChannelSeedingAvailable(request, adminToken!)
        if (seedingAvailable) {
          // Restore [orgAId, orgBId] to verify cross-org channel placement on connect-channel.
          await setRoleAclFeatures(request, adminToken!, {
            roleId: roleId!,
            features: [
              'communication_channels.connect_user_channel',
              'communication_channels.view',
            ],
            organizations: [orgAId!, orgBId!],
          })

          const connectOrgB = await apiRequestWithSelectedOrg(userCtx, 'POST', TEST_SEED_PATH, {
            token: userToken!,
            selectedOrgId: orgBId!,
            data: {
              action: 'connect-channel',
              displayName: `QA Org B Channel ${suffix}`,
            },
          })
          expect(connectOrgB.status(), 'test-seed connect-channel in Org B should return 201').toBe(201)
          const connectOrgBBody = await readJsonSafe<{ channelId?: string }>(connectOrgB)
          orgBChannelId = expectId(connectOrgBBody?.channelId, 'connect-channel should return channelId')

          // Channel created in Org B must NOT be visible/seedable from home Org A.
          const emitInHomeOrg = await apiRequestWithSelectedOrg(userCtx, 'POST', TEST_SEED_PATH, {
            token: userToken!,
            selectedOrgId: orgAId!,
            data: {
              action: 'emit-inbound',
              channelId: orgBChannelId,
              subject: 'cross-org probe',
            },
          })
          expect(
            emitInHomeOrg.status(),
            'test-seed emit-inbound against Org B channel while Org A is selected must return 404',
          ).toBe(404)

          // Same channel IS seedable under its selected Org B, and we immediately purge the seeded inbound rows.
          const emitInOrgB = await apiRequestWithSelectedOrg(userCtx, 'POST', TEST_SEED_PATH, {
            token: userToken!,
            selectedOrgId: orgBId!,
            data: {
              action: 'emit-inbound',
              channelId: orgBChannelId,
              subject: 'same-org probe',
            },
          })
          expect(emitInOrgB.status(), 'test-seed emit-inbound in Org B should return 201').toBe(201)
          const emitInOrgBBody = await readJsonSafe<{
            channelLinkId?: string
            messageId?: string
            conversationId?: string
          }>(emitInOrgB)
          if (emitInOrgBBody?.channelLinkId && emitInOrgBBody?.messageId && emitInOrgBBody?.conversationId) {
            const inboundIds = {
              channelLinkId: emitInOrgBBody.channelLinkId,
              messageId: emitInOrgBBody.messageId,
              conversationId: emitInOrgBBody.conversationId,
            }
            setPendingSeededInbound(inboundIds)
            const purgeRes = await apiRequestWithSelectedOrg(userCtx, 'POST', TEST_SEED_PATH, {
              token: userToken!,
              selectedOrgId: orgBId!,
              data: {
                action: 'purge-inbound',
                channelId: orgBChannelId,
                ...inboundIds,
              },
            })
            expect(purgeRes.status(), 'test-seed purge-inbound in Org B should return 200').toBe(200)
            setPendingSeededInbound(null)
          }

          // Unauthorized om_selected_org must fail closed with 422 organization_selection_invalid.
          const seedUnauthorized = await apiRequestWithSelectedOrg(userCtx, 'POST', TEST_SEED_PATH, {
            token: userToken!,
            selectedOrgId: nonexistentOrgId,
            data: { action: 'list-capture' },
          })
          expect(
            seedUnauthorized.status(),
            'test-seed with unauthorized om_selected_org must fail closed with 422',
          ).toBe(422)
          const seedUnauthorizedBody = await readJsonSafe<{ code?: string }>(seedUnauthorized)
          expect(seedUnauthorizedBody?.code).toBe('organization_selection_invalid')

          // Narrow role to Org B only: selecting revoked home Org A must fail closed with 422.
          await setRoleAclFeatures(request, adminToken!, {
            roleId: roleId!,
            features: [
              'communication_channels.connect_user_channel',
              'communication_channels.view',
            ],
            organizations: [orgBId!],
          })
          const seedRevokedHomeOrg = await apiRequestWithSelectedOrg(userCtx, 'POST', TEST_SEED_PATH, {
            token: userToken!,
            selectedOrgId: orgAId!,
            data: { action: 'list-capture' },
          })
          expect(
            seedRevokedHomeOrg.status(),
            'test-seed selecting revoked home Org A must fail closed with 422',
          ).toBe(422)

          // Unrestricted superadmin under __all__ continues to work.
          const seedAllOrgs = await apiRequestWithSelectedOrg(userCtx, 'POST', TEST_SEED_PATH, {
            token: superadminToken,
            selectedOrgId: '__all__',
            data: { action: 'list-capture' },
          })
          expect(seedAllOrgs.status(), 'Unrestricted All organizations test-seed should succeed').toBe(200)
        }

        // 7. Explicitly empty organization scope (`organizations: []`) must fail closed with 403 across routes.
        await setRoleAclFeatures(request, adminToken!, {
          roleId: roleId!,
          features: [
            'communication_channels.connect_user_channel',
            'communication_channels.view',
          ],
          organizations: [],
        })

        const statusEmptyScope = await apiRequest(userCtx, 'GET', OAUTH_STATUS_PATH, {
          token: userToken!,
        })
        expect(statusEmptyScope.status(), 'OAuth status with empty org scope must return 403').toBe(403)

        const initiateEmptyScope = await apiRequest(userCtx, 'POST', OAUTH_INITIATE_PATH, {
          token: userToken!,
          data: {},
        })
        expect(initiateEmptyScope.status(), 'OAuth initiate with empty org scope must return 403').toBe(403)

        if (seedingAvailable) {
          const seedEmptyScope = await apiRequest(userCtx, 'POST', TEST_SEED_PATH, {
            token: userToken!,
            data: { action: 'list-capture' },
          })
          expect(seedEmptyScope.status(), 'test-seed with empty org scope must return 403').toBe(403)
        }
      })
    } finally {
      const remainingInbound = pendingSeededInbound as
        | { channelLinkId: string; messageId: string; conversationId: string }
        | null
      if (adminToken && orgBChannelId && orgBId && remainingInbound) {
        await apiRequestWithSelectedOrg(request, 'POST', TEST_SEED_PATH, {
          token: adminToken,
          selectedOrgId: orgBId,
          data: {
            action: 'purge-inbound',
            channelId: orgBChannelId,
            ...remainingInbound,
          },
        }).catch(() => undefined)
      }
      if (adminToken && orgBChannelId && orgBId) {
        await deleteChannelInOrg(request, adminToken, orgBChannelId, orgBId)
      }
      await deleteUserIfExists(request, adminToken, userId)
      await deleteRoleIfExists(request, adminToken, roleId)
      await deleteOrganizationIfExists(request, adminToken, orgBId)
      await deleteOrganizationIfExists(request, adminToken, orgAId)
    }
  })
})
