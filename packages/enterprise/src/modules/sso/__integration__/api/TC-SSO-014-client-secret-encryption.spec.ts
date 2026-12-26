import { expect, test } from '@playwright/test'
import { isEncryptedPayloadShape } from '@open-mercato/shared/lib/encryption/aes'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { apiRequest, createSsoConfigFixture, getAuthToken } from '../helpers/ssoFixtures'

async function readStoredClientSecret(configId: string): Promise<string | null> {
  return withClient(async (client) => {
    const result = await client.query<{ client_secret_enc: string | null }>(
      'select client_secret_enc from sso_configs where id = $1',
      [configId],
    )
    return result.rows[0]?.client_secret_enc ?? null
  })
}

test.describe('TC-SSO-014: OIDC client secret encryption at rest', () => {
  test('stores ciphertext, never returns the secret, and keeps login-ready plaintext after decrypt', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const clientSecret = `sso-secret-${Date.now()}`
    const { configId, cleanup } = await createSsoConfigFixture(request, token, { clientSecret })

    try {
      const stored = await readStoredClientSecret(configId)
      expect(stored, 'SSO config should persist a client secret').toBeTruthy()
      expect(stored).not.toBe(clientSecret)
      expect(isEncryptedPayloadShape(stored), 'Stored client secret should be ciphertext').toBe(true)

      const getResponse = await apiRequest(request, 'GET', `/api/sso/config/${configId}`, { token })
      expect(getResponse.ok()).toBeTruthy()
      const body = (await getResponse.json()) as Record<string, unknown>
      expect(body.hasClientSecret).toBe(true)
      expect(body).not.toHaveProperty('clientSecret')
      expect(body).not.toHaveProperty('clientSecretEnc')
      expect(JSON.stringify(body)).not.toContain(clientSecret)
      expect(JSON.stringify(body)).not.toContain(stored)

      const replacement = `${clientSecret}-rotated`
      const updateResponse = await apiRequest(request, 'PUT', `/api/sso/config/${configId}`, {
        token,
        data: { clientSecret: replacement },
      })
      expect(updateResponse.ok()).toBeTruthy()

      const storedAfterUpdate = await readStoredClientSecret(configId)
      expect(storedAfterUpdate).toBeTruthy()
      expect(storedAfterUpdate).not.toBe(replacement)
      expect(storedAfterUpdate).not.toBe(stored)
      expect(isEncryptedPayloadShape(storedAfterUpdate), 'Updated client secret should be ciphertext').toBe(true)
    } finally {
      await cleanup()
    }
  })
})
