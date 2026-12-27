import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import {
  createOrganizationFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteUserIfExists,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { createScimTokenFixture, createSsoConfigFixture, scimRequest } from '../helpers/ssoFixtures'

test.describe('TC-SSO-015: SCIM auto-link and allowed-domain guards (#13978)', () => {
  test('refuses linking existing accounts when autoLinkByEmail is off or domain is disallowed, and allows when enabled and allowed', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'superadmin')
    const { tenantId } = getTokenContext(adminToken)
    const stamp = randomUUID().slice(0, 8)
    const allowedDomain = `scim-allowed-${stamp}.example.com`
    const disallowedDomain = `scim-other-${stamp}.example.com`
    const existingAllowedEmail = `existing-allowed-${stamp}@${allowedDomain}`
    const existingDisallowedEmail = `existing-other-${stamp}@${disallowedDomain}`
    const newAllowedEmail = `new-allowed-${stamp}@${allowedDomain}`
    const newDisallowedEmail = `new-other-${stamp}@${disallowedDomain}`
    const password = `Test-${randomUUID()}!`

    let organizationId: string | null = null
    const userIds: string[] = []
    let cleanupConfig: (() => Promise<void>) | undefined
    let cleanupScimToken: (() => Promise<void>) | undefined
    let configId: string | null = null

    try {
      organizationId = await createOrganizationFixture(request, adminToken, {
        name: `SCIM AutoLink Guard ${stamp}`,
        tenantId,
      })

      const existingAllowedUserId = await createUserFixture(request, adminToken, {
        email: existingAllowedEmail,
        password,
        organizationId,
        roles: [],
      })
      userIds.push(existingAllowedUserId)

      const existingDisallowedUserId = await createUserFixture(request, adminToken, {
        email: existingDisallowedEmail,
        password,
        organizationId,
        roles: [],
      })
      userIds.push(existingDisallowedUserId)

      const config = await createSsoConfigFixture(request, adminToken, {
        organizationId,
        tenantId,
        jitEnabled: false,
        autoLinkByEmail: false,
        issuer: `https://idp-${stamp}.example.com`,
        allowedDomains: [allowedDomain],
      })
      configId = config.configId
      cleanupConfig = config.cleanup

      const scimToken = await createScimTokenFixture(request, adminToken, configId)
      cleanupScimToken = scimToken.cleanup

      await withClient(async (client) => {
        await client.query(
          'update sso_configs set is_active = true where id = $1 and organization_id = $2 and tenant_id = $3',
          [configId, organizationId, tenantId],
        )
      })

      // 1. Auto-link OFF + allowed domain + existing user => refused (403), no identity or deactivation created
      const refusedAutoLinkOff = await scimRequest(
        request,
        'POST',
        '/api/sso/scim/v2/Users',
        scimToken.rawToken,
        {
          schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'],
          userName: existingAllowedEmail,
          externalId: `ext-refused-off-${stamp}`,
          active: false,
        },
        { 'Accept-Language': 'pl' },
      )
      expect(refusedAutoLinkOff.status()).toBe(403)
      const refusedAutoLinkOffBody = await readJsonSafe<{ detail?: string }>(refusedAutoLinkOff)
      expect(refusedAutoLinkOffBody?.detail).toBe(
        'Automatyczne łączenie po adresie e-mail jest wyłączone w tej konfiguracji SSO.',
      )

      // 2. Auto-link OFF + disallowed domain + existing user => refused (403)
      const refusedDisallowedExisting = await scimRequest(
        request,
        'POST',
        '/api/sso/scim/v2/Users',
        scimToken.rawToken,
        {
          schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'],
          userName: existingDisallowedEmail,
          externalId: `ext-refused-domain-${stamp}`,
          active: true,
        },
        { 'Accept-Language': 'pl' },
      )
      expect(refusedDisallowedExisting.status()).toBe(403)
      const refusedDisallowedExistingBody = await readJsonSafe<{ detail?: string }>(refusedDisallowedExisting)
      expect(refusedDisallowedExistingBody?.detail).toBe(
        'Domena adresu e-mail nie należy do dozwolonych domen w tej konfiguracji SSO.',
      )

      // 3. Auto-link OFF + disallowed domain + new user => refused (403)
      const refusedDisallowedNew = await scimRequest(request, 'POST', '/api/sso/scim/v2/Users', scimToken.rawToken, {
        schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'],
        userName: newDisallowedEmail,
        externalId: `ext-refused-new-${stamp}`,
        active: true,
      })
      expect(refusedDisallowedNew.status()).toBe(403)

      // Verify zero identities, deactivations, or disallowed users were persisted
      await withClient(async (client) => {
        const identities = await client.query<{ count: number }>(
          'select count(*)::int as count from sso_identities where sso_config_id = $1 and organization_id = $2 and tenant_id = $3 and deleted_at is null',
          [configId, organizationId, tenantId],
        )
        expect(identities.rows[0]?.count).toBe(0)

        const deactivations = await client.query<{ count: number }>(
          'select count(*)::int as count from sso_user_deactivations where sso_config_id = $1 and organization_id = $2 and tenant_id = $3',
          [configId, organizationId, tenantId],
        )
        expect(deactivations.rows[0]?.count).toBe(0)

        const createdDisallowed = await client.query<{ count: number }>(
          'select count(*)::int as count from users where email = $1 and organization_id = $2 and tenant_id = $3 and deleted_at is null',
          [newDisallowedEmail, organizationId, tenantId],
        )
        expect(createdDisallowed.rows[0]?.count).toBe(0)
      })

      // 4. Auto-link OFF + allowed domain + new user => allowed (201)
      const createdNewAllowed = await scimRequest(request, 'POST', '/api/sso/scim/v2/Users', scimToken.rawToken, {
        schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'],
        userName: newAllowedEmail,
        externalId: `ext-new-allowed-${stamp}`,
        active: true,
      })
      expect(createdNewAllowed.status()).toBe(201)
      const createdNewBody = await readJsonSafe<{ id: string }>(createdNewAllowed)
      expect(createdNewBody?.id).toBeTruthy()
      await withClient(async (client) => {
        const identity = await client.query<{ user_id: string }>(
          'select user_id from sso_identities where id = $1 and sso_config_id = $2 and organization_id = $3 and tenant_id = $4',
          [createdNewBody!.id, configId, organizationId, tenantId],
        )
        expect(identity.rows).toHaveLength(1)
        userIds.push(identity.rows[0]!.user_id)
      })

      // 5. Enable autoLinkByEmail via admin API
      const enableAutoLink = await apiRequest(request, 'PUT', `/api/sso/config/${configId}`, {
        token: adminToken,
        data: { autoLinkByEmail: true },
      })
      expect(enableAutoLink.status()).toBe(200)

      // 6. Auto-link ON + disallowed domain + existing user => STILL refused (403)
      const stillRefusedDisallowed = await scimRequest(request, 'POST', '/api/sso/scim/v2/Users', scimToken.rawToken, {
        schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'],
        userName: existingDisallowedEmail,
        externalId: `ext-still-refused-${stamp}`,
        active: true,
      })
      expect(stillRefusedDisallowed.status()).toBe(403)

      // 7. Auto-link ON + allowed domain + existing user => allowed (201) and links existing user
      const linkedAllowed = await scimRequest(request, 'POST', '/api/sso/scim/v2/Users', scimToken.rawToken, {
        schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'],
        userName: existingAllowedEmail,
        externalId: `ext-linked-${stamp}`,
        active: true,
      })
      expect(linkedAllowed.status()).toBe(201)
      const linkedBody = await readJsonSafe<{ id: string }>(linkedAllowed)
      expect(linkedBody?.id).toBeTruthy()

      await withClient(async (client) => {
        const linked = await client.query<{ user_id: string; idp_subject: string }>(
          'select user_id, idp_subject from sso_identities where id = $1 and sso_config_id = $2 and organization_id = $3 and tenant_id = $4 and deleted_at is null',
          [linkedBody!.id, configId, organizationId, tenantId],
        )
        expect(linked.rows).toEqual([{
          user_id: existingAllowedUserId,
          idp_subject: `ext-linked-${stamp}`,
        }])

        const disallowedIdentities = await client.query<{ count: number }>(
          'select count(*)::int as count from sso_identities where user_id = $1 and sso_config_id = $2 and organization_id = $3 and tenant_id = $4 and deleted_at is null',
          [existingDisallowedUserId, configId, organizationId, tenantId],
        )
        expect(disallowedIdentities.rows[0]?.count).toBe(0)
      })
    } finally {
      await cleanupScimToken?.()
      await cleanupConfig?.()
      for (const userId of [...userIds].reverse()) {
        await deleteUserIfExists(request, adminToken, userId)
      }
      await deleteOrganizationIfExists(request, adminToken, organizationId)
      if (organizationId && configId) {
        await withClient(async (client) => {
          for (const table of ['sso_role_grants', 'sso_user_deactivations', 'scim_provisioning_log', 'sso_identities', 'scim_tokens']) {
            await client.query(
              `delete from ${table} where sso_config_id = $1 and organization_id = $2 and tenant_id = $3`,
              [configId, organizationId, tenantId],
            )
          }
          await client.query(
            'delete from sso_configs where id = $1 and organization_id = $2 and tenant_id = $3',
            [configId, organizationId, tenantId],
          )
        })
      }
    }
  })
})
