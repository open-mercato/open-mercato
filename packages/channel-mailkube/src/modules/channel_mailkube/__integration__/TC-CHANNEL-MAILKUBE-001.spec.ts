import { expect, test } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/authFixtures'
import { apiRequest } from '@open-mercato/core/helpers/integration/api'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

/**
 * TC-CHANNEL-MAILKUBE-001: Mailkube provider registration, tenant scope and credential refusals.
 *
 * Every case is refused before the adapter calls Mailkube (route guards or the credentials schema),
 * so no channel is created, nothing needs cleanup and no request leaves the app. Sending, the key
 * check against `GET /api-keys/me` and the operator sender pin are covered with stubbed HTTP in
 * `lib/__tests__/`.
 */
const TENANT_CONNECT = '/api/communication_channels/channels/connect/tenant-credentials'
const PER_USER_CONNECT = '/api/communication_channels/channels/connect/credentials'
const INTEGRATION_DETAIL = '/api/integrations/channel_mailkube'

const wellFormedCredentials = {
  apiKey: 'tc-channel-mailkube-001-not-a-real-key',
  fromAddress: 'no-reply@example.com',
}

type CredentialField = { key?: string; type?: string; required?: boolean }

test.describe('TC-CHANNEL-MAILKUBE-001: Mailkube provider registration and credential refusals', () => {
  test('per-user connect with providerKey=mailkube is refused (403, tenant-scoped)', async ({ request }) => {
    const token = await getAuthToken(request)
    const response = await apiRequest(request, 'POST', PER_USER_CONNECT, {
      token,
      data: {
        providerKey: 'mailkube',
        displayName: 'Mailkube per-user (refused)',
        credentials: wellFormedCredentials,
      },
    })

    expect(response.status(), 'route should not 5xx').toBeLessThan(500)
    expect(response.status(), 'authenticated request should not 401').not.toBe(401)
    // 403 rather than 404 (no_adapter) shows the adapter is registered.
    expect(response.status()).toBe(403)
    const body = await readJsonSafe<{ code?: string }>(response)
    expect(body?.code).toBe('provider_is_tenant_scoped')
  })

  test('tenant connect with empty credentials reaches validateCredentials (422)', async ({ request }) => {
    const token = await getAuthToken(request)
    const response = await apiRequest(request, 'POST', TENANT_CONNECT, {
      token,
      data: { providerKey: 'mailkube', displayName: 'Mailkube tenant connect', credentials: {} },
    })

    expect(response.status(), 'route should not 5xx').toBeLessThan(500)
    expect(response.status(), 'authenticated request should not 401').not.toBe(401)
    expect(response.status(), 'registered adapter should reject empty credentials').toBe(422)
    const body = await readJsonSafe<{ fieldErrors?: Record<string, string> }>(response)
    expect(Object.keys(body?.fieldErrors ?? {})).toEqual(expect.arrayContaining(['apiKey', 'fromAddress']))
  })

  test('tenant connect refuses an invalid From address before calling Mailkube', async ({ request }) => {
    const token = await getAuthToken(request)
    const response = await apiRequest(request, 'POST', TENANT_CONNECT, {
      token,
      data: {
        providerKey: 'mailkube',
        displayName: 'Mailkube invalid From (refused)',
        credentials: { ...wellFormedCredentials, fromAddress: 'not-an-email-address' },
      },
    })

    expect(response.status(), 'route should not 5xx').toBeLessThan(500)
    expect(response.status(), 'an invalid From address must be refused at save time').toBe(422)
    const body = await readJsonSafe<{ fieldErrors?: Record<string, string> }>(response)
    expect(body?.fieldErrors?.fromAddress, 'the refusal must name the fromAddress field').toBeTruthy()
    // An apiKey error here would mean the key check against Mailkube ran.
    expect(body?.fieldErrors?.apiKey).toBeUndefined()
  })

  test('the integration definition exposes a secret apiKey and a fromAddress field', async ({ request }) => {
    const token = await getAuthToken(request)
    const response = await apiRequest(request, 'GET', INTEGRATION_DETAIL, { token })

    expect(response.status(), 'channel_mailkube integration should be registered').toBe(200)
    const body = await readJsonSafe<{
      integration?: {
        id?: string
        providerKey?: string
        hub?: string
        credentials?: { fields?: CredentialField[] }
      }
    }>(response)
    expect(body?.integration?.id).toBe('channel_mailkube')
    expect(body?.integration?.providerKey).toBe('mailkube')
    expect(body?.integration?.hub).toBe('communication_channels')
    const fields = body?.integration?.credentials?.fields ?? []
    expect(fields.find((field) => field.key === 'apiKey')).toMatchObject({ type: 'secret', required: true })
    expect(fields.find((field) => field.key === 'fromAddress')).toMatchObject({ type: 'text', required: true })
  })

  test('both connect routes reject unauthenticated callers', async ({ request }) => {
    for (const url of [PER_USER_CONNECT, TENANT_CONNECT]) {
      const response = await apiRequest(request, 'POST', url, {
        token: '',
        data: { providerKey: 'mailkube', displayName: 'Mailkube', credentials: wellFormedCredentials },
      })
      expect(response.status(), `${url} must require authentication`).toBe(401)
    }
  })
})
