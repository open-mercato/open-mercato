import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  isolatedAppInstanceUnavailableReason,
  startIsolatedAppInstance,
  type IsolatedAppInstance,
} from '@open-mercato/core/helpers/integration/appInstance'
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
import { deleteGeneralEntityIfExists, expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createMinimalRoleUser, type ScopedActor } from '@open-mercato/core/helpers/integration/scopedActorFixtures'

/**
 * TC-CHANNEL-SES-001 — Amazon SES tenant-scope enforcement, credential
 * validation, and server AWS identity opt-in guard (#13915).
 *
 * `@open-mercato/channel-ses` uses the server's ambient AWS credential chain
 * rather than per-tenant secrets. It therefore declares `channelScope: 'tenant'`
 * and implements `validateCredentials` so:
 *  - a minimal per-user connector (`communication_channels.connect_user_channel`)
 *    is refused with 403 (`provider_is_tenant_scoped`) on the per-user connect
 *    route (matching the SMTP control) and refused with 403 on the tenant
 *    connect route;
 *  - a minimal tenant connector (`communication_channels.connect_user_channel`,
 *    `communication_channels.connect_tenant_channel`, `communication_channels.admin`)
 *    is still refused with 403 (`provider_is_tenant_scoped`) on the per-user
 *    route and receives 422 structured field errors (`region`, `fromAddress`)
 *    for empty credentials on the tenant route;
 *  - on an isolated app instance with `OM_CHANNEL_SES_ALLOW_SERVER_IDENTITY=false`,
 *    valid SES credentials are refused with 422 (`server_identity_disabled`) and
 *    no channel is created;
 *  - on an isolated app instance with `OM_CHANNEL_SES_ALLOW_SERVER_IDENTITY=true`,
 *    valid SES credentials succeed (`201`) and the created tenant channel is
 *    cleaned up via admin delete.
 */
const TENANT_CONNECT = '/api/communication_channels/channels/connect/tenant-credentials'
const PER_USER_CONNECT = '/api/communication_channels/channels/connect/credentials'
const STATIC_READY_PATH = '/file.svg'
const unavailableReason = isolatedAppInstanceUnavailableReason()

function makeValidSesPayload(tag: string) {
  return {
    region: 'eu-west-1',
    fromAddress: `ses-${tag}-${randomUUID().slice(0, 8)}@example.test`,
  }
}

async function createTenantWideRoleUser(
  request: Parameters<typeof getAuthToken>[0],
  input: { label: string; features: string[] },
): Promise<{ token: string; cleanup: () => Promise<void> }> {
  const superadminToken = await getAuthToken(request, 'superadmin')
  const adminToken = await getAuthToken(request, 'admin')
  const { tenantId, organizationId } = getTokenContext(adminToken)
  const suffix = `${Date.now()}-${randomUUID().slice(0, 8)}`
  const roleName = `qa-${input.label}-${suffix}`
  const email = `${roleName}@acme.com`
  const password = `QaPass!${suffix}`
  let roleId: string | null = null
  let userId: string | null = null

  const cleanup = async () => {
    const uid = userId
    const rid = roleId
    userId = null
    roleId = null
    await deleteUserIfExists(request, superadminToken, uid)
    await deleteRoleIfExists(request, superadminToken, rid)
  }

  try {
    roleId = await createRoleFixture(request, superadminToken, { name: roleName, tenantId })
    await setRoleAclFeatures(request, superadminToken, {
      roleId,
      features: input.features,
      organizations: null,
    })
    userId = await createUserFixture(request, superadminToken, {
      email,
      password,
      organizationId,
      roles: [roleId],
      name: `QA ${input.label}`,
    })
    const token = await getAuthToken(request, email, password)
    return { token, cleanup }
  } catch (error) {
    await cleanup()
    throw error
  }
}

function useSesFlagInstance(flagValue: 'false' | 'true'): () => IsolatedAppInstance {
  let instance: IsolatedAppInstance | null = null

  test.beforeAll(async () => {
    test.setTimeout(240_000)
    instance = await startIsolatedAppInstance({
      env: { OM_CHANNEL_SES_ALLOW_SERVER_IDENTITY: flagValue },
      readyPath: STATIC_READY_PATH,
    })
  })

  test.afterAll(async () => {
    await instance?.stop()
  })

  return () => {
    if (!instance) throw new Error(`[internal] isolated SES app instance (${flagValue}) is not running`)
    return instance
  }
}

test.describe('TC-CHANNEL-SES-001: Amazon SES tenant scope and server identity guard', () => {
  test('minimal per-user actor is refused on per-user SES (matching SMTP control) and on tenant connect', async ({
    request,
  }) => {
    test.slow()
    let perUserActor: ScopedActor | null = null
    try {
      perUserActor = await createMinimalRoleUser(request, {
        label: 'ses-per-user',
        features: ['communication_channels.connect_user_channel'],
      })

      const sesResponse = await apiRequest(request, 'POST', PER_USER_CONNECT, {
        token: perUserActor.token,
        data: {
          providerKey: 'ses',
          displayName: 'Personal SES (should be refused)',
          credentials: makeValidSesPayload('per-user'),
        },
      })
      expect(sesResponse.status(), 'route should not 5xx').toBeLessThan(500)
      expect(sesResponse.status(), 'per-user actor must not connect a personal SES channel').toBe(403)
      const sesBody = await readJsonSafe<{ code?: string }>(sesResponse)
      expect(sesBody?.code).toBe('provider_is_tenant_scoped')

      const smtpResponse = await apiRequest(request, 'POST', PER_USER_CONNECT, {
        token: perUserActor.token,
        data: {
          providerKey: 'smtp',
          displayName: 'Personal SMTP control (should be refused)',
          credentials: {
            host: 'smtp.example.com',
            port: 587,
            tls: 'starttls',
            user: 'mailer',
            password: 'not-a-real-password',
            fromAddress: 'me@example.test',
          },
        },
      })
      expect(smtpResponse.status(), 'smtp control stays 403').toBe(403)
      const smtpBody = await readJsonSafe<{ code?: string }>(smtpResponse)
      expect(smtpBody?.code).toBe('provider_is_tenant_scoped')

      const tenantResponse = await apiRequest(request, 'POST', TENANT_CONNECT, {
        token: perUserActor.token,
        data: {
          providerKey: 'ses',
          displayName: 'Per-user actor tenant SES (should be refused)',
          credentials: makeValidSesPayload('per-user-tenant'),
        },
      })
      expect(tenantResponse.status(), 'actor without connect_tenant_channel cannot call tenant connect').toBe(403)
    } finally {
      await perUserActor?.cleanup()
    }
  })

  test('minimal tenant-manager actor is refused on per-user SES and reaches validateCredentials for empty credentials', async ({
    request,
  }) => {
    test.slow()
    let tenantActor: { token: string; cleanup: () => Promise<void> } | null = null
    try {
      tenantActor = await createTenantWideRoleUser(request, {
        label: 'ses-tenant-mgr',
        features: [
          'communication_channels.connect_user_channel',
          'communication_channels.connect_tenant_channel',
        ],
      })

      const perUserResponse = await apiRequest(request, 'POST', PER_USER_CONNECT, {
        token: tenantActor.token,
        data: {
          providerKey: 'ses',
          displayName: 'Tenant actor personal SES (should be refused)',
          credentials: makeValidSesPayload('tenant-personal'),
        },
      })
      expect(perUserResponse.status()).toBe(403)
      const perUserBody = await readJsonSafe<{ code?: string }>(perUserResponse)
      expect(perUserBody?.code).toBe('provider_is_tenant_scoped')

      const emptyResponse = await apiRequest(request, 'POST', TENANT_CONNECT, {
        token: tenantActor.token,
        data: {
          providerKey: 'ses',
          displayName: 'SES — empty credentials',
          credentials: {},
        },
      })
      expect(emptyResponse.status(), 'route should not 5xx').toBeLessThan(500)
      expect(emptyResponse.status(), 'registered SES adapter should reject empty credentials').toBe(422)
      const emptyBody = await readJsonSafe<{
        fieldErrors?: Record<string, string>
        fieldErrorCodes?: Record<string, string>
      }>(emptyResponse)
      expect(Object.keys(emptyBody?.fieldErrors ?? {})).toEqual(
        expect.arrayContaining(['region', 'fromAddress']),
      )
      expect(emptyBody?.fieldErrorCodes).toMatchObject({
        region: 'required',
        fromAddress: 'required',
      })
    } finally {
      await tenantActor?.cleanup()
    }
  })

  test('both connect routes reject unauthenticated callers', async ({ request }) => {
    for (const url of [PER_USER_CONNECT, TENANT_CONNECT]) {
      const response = await apiRequest(request, 'POST', url, {
        token: '',
        data: { providerKey: 'ses', displayName: 'SES', credentials: makeValidSesPayload('unauth') },
      })
      expect(response.status(), `${url} must require authentication`).toBe(401)
    }
  })

  test.describe('isolated instance with OM_CHANNEL_SES_ALLOW_SERVER_IDENTITY=false', () => {
    test.skip(unavailableReason !== null, `Dedicated app instance ${unavailableReason}`)
    const disabledInstance = useSesFlagInstance('false')

    test('refuses valid SES credentials without operator opt-in (422, server_identity_disabled)', async ({
      request,
    }) => {
      test.slow()
      let tenantActor: { token: string; cleanup: () => Promise<void> } | null = null
      try {
        tenantActor = await createTenantWideRoleUser(request, {
          label: 'ses-flag-off',
          features: ['communication_channels.connect_tenant_channel'],
        })

        const response = await request.post(`${disabledInstance().baseUrl}${TENANT_CONNECT}`, {
          headers: {
            Authorization: `Bearer ${tenantActor.token}`,
            'Content-Type': 'application/json',
          },
          data: {
            providerKey: 'ses',
            displayName: 'SES — server identity disabled',
            credentials: makeValidSesPayload('flag-off'),
          },
        })

        expect(response.status(), 'route should not 5xx').toBeLessThan(500)
        expect(response.status(), 'server AWS identity must require explicit operator opt-in').toBe(422)
        const body = await readJsonSafe<{
          fieldErrors?: Record<string, string>
          fieldErrorCodes?: Record<string, string>
        }>(response)
        expect(body?.fieldErrors?._form).toMatch(/OM_CHANNEL_SES_ALLOW_SERVER_IDENTITY/)
        expect(body?.fieldErrorCodes?._form).toBe('server_identity_disabled')
      } finally {
        await tenantActor?.cleanup()
      }
    })
  })

  test.describe('isolated instance with OM_CHANNEL_SES_ALLOW_SERVER_IDENTITY=true', () => {
    test.skip(unavailableReason !== null, `Dedicated app instance ${unavailableReason}`)
    const enabledInstance = useSesFlagInstance('true')

    test('allows a tenant-scoped SES connection once the operator enables server identity and cleans up', async ({
      request,
    }) => {
      test.slow()
      const stamp = randomUUID()
      const ownerToken = await getAuthToken(request, 'superadmin')
      let tenantId: string | null = null
      let organizationId: string | null = null
      let roleId: string | null = null
      let userId: string | null = null
      let actorToken: string | null = null
      let createdChannelId: string | null = null

      try {
        const tenantRes = await apiRequest(request, 'POST', '/api/directory/tenants', {
          token: ownerToken,
          data: { name: `QA SES flag-on ${stamp}` },
        })
        expect(tenantRes.status()).toBe(201)
        tenantId = expectId((await readJsonSafe<{ id?: string }>(tenantRes))?.id, 'SES flag-on tenant')

        organizationId = await createOrganizationFixture(request, ownerToken, {
          name: `QA SES flag-on org ${stamp}`,
          tenantId,
        })

        const roleName = `qa-ses-flag-on-${stamp}`
        const email = `${roleName}@example.test`
        const password = `SesFlag-${randomUUID()}!`
        roleId = await createRoleFixture(request, ownerToken, { name: roleName, tenantId })
        await setRoleAclFeatures(request, ownerToken, {
          roleId,
          features: [
            'communication_channels.connect_tenant_channel',
            'communication_channels.admin',
            'communication_channels.manage',
          ],
          organizations: null,
        })
        userId = await createUserFixture(request, ownerToken, {
          email,
          password,
          organizationId,
          roles: [roleName],
        })
        actorToken = await getAuthToken(request, email, password)

        const payload = makeValidSesPayload('flag-on')
        const response = await request.post(`${enabledInstance().baseUrl}${TENANT_CONNECT}`, {
          headers: {
            Authorization: `Bearer ${actorToken}`,
            'Content-Type': 'application/json',
          },
          data: {
            providerKey: 'ses',
            displayName: 'SES — server identity enabled',
            credentials: payload,
          },
        })

        expect(response.status(), 'operator opt-in allows connecting a tenant SES channel').toBe(201)
        const body = await readJsonSafe<{ channelId?: string; externalIdentifier?: string }>(response)
        expect(typeof body?.channelId).toBe('string')
        createdChannelId = body?.channelId ?? null
        expect(body?.externalIdentifier).toBe(payload.fromAddress)
      } finally {
        if (createdChannelId && actorToken) {
          const del = await request.delete(
            `${enabledInstance().baseUrl}/api/communication_channels/admin/channels/${encodeURIComponent(createdChannelId)}`,
            {
              headers: { Authorization: `Bearer ${actorToken}` },
            },
          )
          expect(del.status(), 'cleanup of connected tenant SES channel').toBe(204)
        }
        if (tenantId) {
          await withClient(async (client) => {
            await client.query('delete from integration_credentials where tenant_id = $1', [tenantId])
            await client.query('delete from communication_channels where tenant_id = $1', [tenantId])
          })
        }
        await deleteUserIfExists(request, ownerToken, userId)
        await deleteRoleIfExists(request, ownerToken, roleId)
        await deleteOrganizationIfExists(request, ownerToken, organizationId)
        if (tenantId) {
          await deleteGeneralEntityIfExists(request, ownerToken, '/api/directory/tenants', tenantId)
        }
      }
    })
  })
})
