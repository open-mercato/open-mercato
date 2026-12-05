import { expect, test } from '@playwright/test'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { getAuthToken } from '@open-mercato/core/helpers/integration/authFixtures'
import { apiRequest } from '@open-mercato/core/helpers/integration/api'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createMs365Sandbox, MS365_INTEGRATION_ID } from './fixtures'

type JsonRecord = Record<string, unknown>

const BASE_URL = process.env.BASE_URL?.trim() || ''
const GRAPH_ORIGIN = 'https://graph.microsoft.com'
const DEFAULT_SCOPES = [
  'offline_access',
  'openid',
  'profile',
  'email',
  `${GRAPH_ORIGIN}/User.Read`,
  `${GRAPH_ORIGIN}/Mail.ReadWrite`,
  `${GRAPH_ORIGIN}/Mail.Send`,
]
const CONTACTS_READ_SCOPE = `${GRAPH_ORIGIN}/Contacts.Read`

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function findCredentialField(value: unknown, key: string): JsonRecord | null {
  if (Array.isArray(value)) {
    for (const entry of value) {
      const found = findCredentialField(entry, key)
      if (found) return found
    }
    return null
  }
  if (!isRecord(value)) return null
  if (value.key === key && typeof value.type === 'string') return value
  for (const nested of Object.values(value)) {
    const found = findCredentialField(nested, key)
    if (found) return found
  }
  return null
}

function sortedScopes(authorizeUrl: string): string[] {
  const scope = new URL(authorizeUrl).searchParams.get('scope') ?? ''
  return scope.split(' ').filter((entry) => entry.length > 0).sort()
}

/**
 * TC-CHANNEL-MS365-006 — Microsoft 365 appears in Integrations with its credential fields.
 *
 * The provider registers an `IntegrationDefinition` (`channel_ms365`) in the
 * communication category. The detail API must expose the four tenant credential
 * fields (client id, client secret, tenant id, scopes) and the Integrations
 * page must list the provider so an admin can find it.
 *
 * Phase 2 of the Outlook contacts import adds the boolean `contactsImportEnabled`
 * field: it round-trips through the credentials API, and only when it is on does
 * the OAuth initiate URL ask for the extra delegated `Contacts.Read` scope. With
 * it off the requested scopes stay exactly today's defaults (TC-CHANNEL-MS365-003).
 */
test.describe('TC-CHANNEL-MS365-006: Microsoft 365 integration card', () => {
  test('GET /api/integrations/channel_ms365 exposes the tenant credential fields', async ({ request }) => {
    const token = await getAuthToken(request)
    const response = await apiRequest(request, 'GET', '/api/integrations/channel_ms365', { token })
    expect(response.status()).toBe(200)
    const body = (await readJsonSafe(response)) as JsonRecord
    const serialized = JSON.stringify(body)
    for (const key of ['clientId', 'clientSecret', 'tenantId', 'scopes']) {
      expect(serialized, `credential field ${key} should be declared`).toContain(`"${key}"`)
    }
    expect(serialized).toContain('"ms365"')
    expect(serialized).toContain('communication_channels')
  })

  test('contactsImportEnabled is a boolean credential field that round-trips and adds Contacts.Read only when on', async ({ request }) => {
    const token = await getAuthToken(request)
    const detail = await apiRequest(request, 'GET', `/api/integrations/${MS365_INTEGRATION_ID}`, { token })
    expect(detail.status()).toBe(200)
    const field = findCredentialField(await readJsonSafe(detail), 'contactsImportEnabled')
    expect(field, 'contactsImportEnabled should be declared as a credential field').not.toBeNull()
    expect(field?.type).toBe('boolean')

    const sandbox = await createMs365Sandbox(request, 'TC-MS365-006')
    const headers = { Authorization: `Bearer ${sandbox.token}`, 'Content-Type': 'application/json' }
    const initiateUrl = `${BASE_URL}/api/communication_channels/oauth/ms365/initiate`
    const baseCredentials = {
      clientId: 'tc-ms365-006-client-id',
      clientSecret: 'tc-ms365-006-client-secret',
      tenantId: '',
      scopes: '',
    }
    const readSavedFlag = async (): Promise<unknown> => {
      const response = await apiRequest(request, 'GET', `/api/integrations/${MS365_INTEGRATION_ID}/credentials`, {
        token: sandbox.token,
      })
      expect(response.status()).toBe(200)
      const body = (await readJsonSafe(response)) as { credentials?: JsonRecord } | null
      return body?.credentials?.contactsImportEnabled
    }
    const initiateScopes = async (): Promise<string[]> => {
      const response = await request.post(initiateUrl, { headers, data: { returnUrl: '/backend/profile/communication-channels' } })
      expect(response.status(), await response.text()).toBe(200)
      const body = (await readJsonSafe(response)) as { authorizeUrl?: string } | null
      expect(typeof body?.authorizeUrl).toBe('string')
      return sortedScopes(body?.authorizeUrl as string)
    }
    try {
      await sandbox.saveClientCredentials({ ...baseCredentials, contactsImportEnabled: true })
      expect(await readSavedFlag()).toBe(true)
      expect(await initiateScopes()).toEqual([...DEFAULT_SCOPES, CONTACTS_READ_SCOPE].sort())

      await sandbox.saveClientCredentials({ ...baseCredentials, contactsImportEnabled: false })
      expect(await readSavedFlag()).toBe(false)
      expect(await initiateScopes()).toEqual([...DEFAULT_SCOPES].sort())
    } finally {
      await sandbox.dispose()
    }
  })

  test('the Integrations page lists Microsoft 365', async ({ page }) => {
    await login(page, 'admin')
    await page.goto('/backend/integrations')
    await expect(page.getByText('Microsoft 365', { exact: false }).first()).toBeVisible({ timeout: 30_000 })
  })
})
