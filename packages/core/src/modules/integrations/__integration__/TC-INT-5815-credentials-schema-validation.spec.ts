import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  apiRequestWithSelectedOrg,
  createOrganizationFixture,
  deleteOrganizationIfExists,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

const MASKED_SECRET_VALUE = '__om_secret_unchanged__'

type ErrorBody = {
  error?: string
  details?: {
    fieldErrors?: Record<string, string>
  }
}

type CredentialsBody = {
  credentials?: Record<string, unknown>
  secretFieldsConfigured?: Record<string, boolean>
}

/**
 * TC-INT-5815: Integration credentials save path enforces declared schema rules
 *
 * Regression for issue #5815:
 * - Rejects malformed `fromAddress` values with HTTP 422 and fieldErrors without persisting.
 * - Rejects explicit blank/null required non-secret fields with HTTP 422.
 * - Allows valid saves and partial masked-secret updates without corrupting or leaking secrets.
 */
test.describe('TC-INT-5815: integration credentials schema validation', () => {
  test('channel_ses rejects invalid fromAddress and blank required fields, accepts valid save', async ({ request }) => {
    const token = await getAuthToken(request, 'superadmin')
    const probe = await apiRequest(request, 'GET', '/api/integrations/channel_ses/credentials', { token })
    test.skip(probe.status() === 404, 'channel_ses is not enabled in this build')
    test.skip(probe.status() === 503, 'Integration credentials encryption is unavailable in this environment')
    expect(probe.status()).toBe(200)

    const { tenantId } = getTokenContext(token)
    let organizationId: string | null = null
    const credentialsPath = '/api/integrations/channel_ses/credentials'

    try {
      organizationId = await createOrganizationFixture(request, token, { name: `issue-5815-ses-${randomUUID()}`, tenantId })
      const selectedOrgId = organizationId
      const write = (credentials: Record<string, unknown>) =>
        apiRequestWithSelectedOrg(request, 'PUT', credentialsPath, { token, selectedOrgId, data: { credentials } })
      const read = () =>
        apiRequestWithSelectedOrg(request, 'GET', credentialsPath, { token, selectedOrgId })

      const invalidEmail = 'NOT-AN-EMAIL-1234'
      const invalidRes = await write({ region: 'eu-west-2', fromAddress: invalidEmail })
      expect(invalidRes.status()).toBe(422)
      const invalidBody = await readJsonSafe<ErrorBody>(invalidRes)
      expect(invalidBody?.details?.fieldErrors?.fromAddress).toBeTruthy()
      expect(JSON.stringify(invalidBody)).not.toContain(invalidEmail)

      const afterInvalid = await readJsonSafe<CredentialsBody>(await read())
      expect(afterInvalid?.credentials?.fromAddress).toBeUndefined()

      const blankRegion = await write({ region: '   ', fromAddress: 'ok@example.com' })
      expect(blankRegion.status()).toBe(422)
      expect((await readJsonSafe<ErrorBody>(blankRegion))?.details?.fieldErrors?.region).toBeTruthy()

      const nullSender = await write({ region: 'eu-west-2', fromAddress: null })
      expect(nullSender.status()).toBe(422)
      expect((await readJsonSafe<ErrorBody>(nullSender))?.details?.fieldErrors?.fromAddress).toBeTruthy()

      const validRes = await write({ region: 'eu-west-2', fromAddress: 'ok@example.com' })
      expect(validRes.status()).toBe(200)

      const afterValid = await readJsonSafe<CredentialsBody>(await read())
      expect(afterValid?.credentials?.region).toBe('eu-west-2')
      expect(afterValid?.credentials?.fromAddress).toBe('ok@example.com')
    } finally {
      if (organizationId) {
        await apiRequestWithSelectedOrg(request, 'PUT', credentialsPath, {
          token,
          selectedOrgId: organizationId,
          data: { credentials: {} },
        }).catch(() => undefined)
      }
      await deleteOrganizationIfExists(request, token, organizationId)
    }
  })

  test('channel_resend rejects invalid fromAddress on masked update without leaking or overwriting secret', async ({ request }) => {
    const token = await getAuthToken(request, 'superadmin')
    const probe = await apiRequest(request, 'GET', '/api/integrations/channel_resend/credentials', { token })
    test.skip(probe.status() === 404, 'channel_resend is not enabled in this build')
    test.skip(probe.status() === 503, 'Integration credentials encryption is unavailable in this environment')
    expect(probe.status()).toBe(200)

    const { tenantId } = getTokenContext(token)
    let organizationId: string | null = null
    const credentialsPath = '/api/integrations/channel_resend/credentials'
    const secret = `re_fixture_${randomUUID()}`

    try {
      organizationId = await createOrganizationFixture(request, token, { name: `issue-5815-resend-${randomUUID()}`, tenantId })
      const selectedOrgId = organizationId
      const write = (credentials: Record<string, unknown>, unchangedSecretFields?: string[]) =>
        apiRequestWithSelectedOrg(request, 'PUT', credentialsPath, {
          token,
          selectedOrgId,
          data: { credentials, unchangedSecretFields },
        })
      const read = () =>
        apiRequestWithSelectedOrg(request, 'GET', credentialsPath, { token, selectedOrgId })

      expect((await write({ apiKey: secret, fromAddress: 'initial@example.com' })).status()).toBe(200)

      const invalidMasked = await write({ apiKey: MASKED_SECRET_VALUE, fromAddress: 'NOT-AN-EMAIL-1234' })
      expect(invalidMasked.status()).toBe(422)
      const invalidBody = await readJsonSafe<ErrorBody>(invalidMasked)
      expect(invalidBody?.details?.fieldErrors?.fromAddress).toBeTruthy()
      expect(JSON.stringify(invalidBody)).not.toContain(secret)

      const validMasked = await write({ fromAddress: 'updated@example.com' }, ['apiKey'])
      expect(validMasked.status()).toBe(200)

      const afterValid = await readJsonSafe<CredentialsBody>(await read())
      expect(afterValid?.credentials?.fromAddress).toBe('updated@example.com')
      expect(afterValid?.credentials?.apiKey).toBe(MASKED_SECRET_VALUE)
      expect(afterValid?.secretFieldsConfigured?.apiKey).toBe(true)
    } finally {
      if (organizationId) {
        await apiRequestWithSelectedOrg(request, 'PUT', credentialsPath, {
          token,
          selectedOrgId: organizationId,
          data: { credentials: {} },
        }).catch(() => undefined)
      }
      await deleteOrganizationIfExists(request, token, organizationId)
    }
  })
})
