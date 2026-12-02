import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { postXeroFakesAction } from './helpers/xeroTestFakes'
import {
  closeXeroSeamOrganization,
  openXeroSeamOrganization,
  startXeroSeam,
  type XeroSeamOrganization,
} from './helpers/xeroSeamOrganization'

const CREDENTIALS_PATH = '/api/integrations/sync_xero/credentials'
/** The seam's Client Secret is 24 random bytes in base64url (32 characters); seam-control.test.ts pins that shape. */
const SEAM_SECRET_SHAPE = /[A-Za-z0-9_-]{32,}/

function collectKeysAndStrings(value: unknown, found: { keys: string[]; strings: string[] } = { keys: [], strings: [] }) {
  if (typeof value === 'string') found.strings.push(value)
  else if (Array.isArray(value)) value.forEach((entry) => collectKeysAndStrings(entry, found))
  else if (value && typeof value === 'object') {
    for (const [key, entry] of Object.entries(value)) {
      found.keys.push(key)
      collectKeysAndStrings(entry, found)
    }
  }
  return found
}

function expectNoSecret(label: string, body: unknown): void {
  const { keys, strings } = collectKeysAndStrings(body)
  expect(keys, label).not.toContain('clientSecret')
  expect(strings.filter((value) => SEAM_SECRET_SHAPE.test(value)), label).toEqual([])
}

async function saveClientConfiguration(request: APIRequestContext, token: string, clientId: string, clientSecret: string): Promise<void> {
  const response = await apiRequest(request, 'PUT', CREDENTIALS_PATH, { token, data: { credentials: { clientId, clientSecret } } })
  expect(response.status(), await response.text()).toBe(200)
}

/**
 * TC-XERO-005: the test-only seam route never takes over an organization that holds real Xero
 * state, and its reset never erases such an organization's rows. Every write lands in a throwaway
 * organization the spec creates, so a skipped or failed run never touches existing credentials.
 */
test.describe('TC-XERO-005: the Xero test seam refuses organizations with real Xero state', () => {
  let adminToken = ''
  let organization: (XeroSeamOrganization & { token: string }) | null = null

  test.beforeEach(async ({ request }) => {
    organization = null
    adminToken = await getAuthToken(request, 'admin')
    organization = await openXeroSeamOrganization(request, adminToken, 'TC-XERO-005')
    test.skip(!organization, 'OM_ENABLE_TEST_OAUTH_GRANTS is off in the app under test')
  })

  test.afterEach(async ({ request }) => {
    await closeXeroSeamOrganization(request, adminToken, organization)
    organization = null
  })

  function seamOrganization(): XeroSeamOrganization & { token: string } {
    if (!organization) throw new Error('[internal] TC-XERO-005 runs without its throwaway organization')
    return organization
  }

  function seamToken(): string {
    return seamOrganization().token
  }

  test('start answers 409 and reset refuses an organization with a real Client ID', async ({ request }) => {
    const token = seamToken()
    await saveClientConfiguration(request, token, 'A1B2C3D4E5F60718293A4B5C6D7E8F90', 'real-looking-secret')

    const start = await postXeroFakesAction(request, token, { action: 'start' })
    expect(start.status).toBe(409)
    expect(start.body).toMatchObject({ code: 'real_xero_state' })

    const reset = await postXeroFakesAction(request, token, { action: 'reset' })
    expect(reset.status).toBe(409)
    expect(reset.body).toMatchObject({ code: 'not_seam_organization' })

    const credentials = await apiRequest(request, 'GET', CREDENTIALS_PATH, { token })
    expect(JSON.stringify(await credentials.json())).toContain('A1B2C3D4E5F60718293A4B5C6D7E8F90')
  })

  test('start succeeds once the organization holds no Xero state, and no seam response carries the Client Secret', async ({ request }) => {
    const started = await startXeroSeam(request, seamOrganization())
    expect(started.clientId).toMatch(/^om_test_seam_[0-9a-f]+$/)
    expect(Object.keys(started).sort()).toEqual(['authorizationEndpoint', 'clientId', 'started'])
    expectNoSecret('start', started)

    const restarted = await postXeroFakesAction(request, seamToken(), { action: 'start' })
    expect(restarted.status).toBe(200)
    expectNoSecret('start again', restarted.body)

    const counters = await postXeroFakesAction(request, seamToken(), { action: 'counters' })
    expect(counters.status).toBe(200)
    expectNoSecret('counters', counters.body)

    const reset = await postXeroFakesAction(request, seamToken(), { action: 'reset' })
    expect(reset.status, JSON.stringify(reset.body)).toBe(200)
    seamOrganization().seamStarted = false
    expectNoSecret('reset', reset.body)
  })
})
