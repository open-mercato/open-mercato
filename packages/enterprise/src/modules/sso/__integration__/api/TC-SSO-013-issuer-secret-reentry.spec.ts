import { expect, test } from '@playwright/test'
import { isEncryptedPayloadShape } from '@open-mercato/shared/lib/encryption/aes'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { apiRequest, createSsoConfigFixture, getAuthToken } from '../helpers/ssoFixtures'

type PersistedConfigRow = {
  name: string | null
  issuer: string | null
  client_id: string | null
  client_secret_enc: string | null
  updated_at: Date
}

async function readPersistedConfig(configId: string): Promise<PersistedConfigRow> {
  return withClient(async (client) => {
    const result = await client.query<PersistedConfigRow>(
      'select name, issuer, client_id, client_secret_enc, updated_at from sso_configs where id = $1',
      [configId],
    )
    expect(result.rows[0], 'SSO config row should exist in database').toBeTruthy()
    return result.rows[0]!
  })
}

test.describe('TC-SSO-013: Require fresh client secret when issuer or clientId changes', () => {
  test('rejects issuer or clientId change without clientSecret (422, unchanged), accepts with new secret (200), and preserves secret on unrelated edits', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const initialIssuer = 'https://original-idp.example.com/realms/acme'
    const initialClientId = 'client-initial-13905'
    const { configId, cleanup } = await createSsoConfigFixture(request, token, {
      name: 'Initial SSO Config',
      issuer: initialIssuer,
      clientId: initialClientId,
      clientSecret: 'initial-write-only-secret',
    })

    try {
      const initialRow = await readPersistedConfig(configId)
      expect(initialRow.client_secret_enc).toBeTruthy()

      // 1. Changing issuer without clientSecret returns 422 and leaves everything unchanged
      const issuerWithoutSecret = await apiRequest(request, 'PUT', `/api/sso/config/${configId}`, {
        token,
        data: {
          name: 'Should Not Persist',
          issuer: 'https://idp.attacker.example',
        },
      })
      expect(issuerWithoutSecret.status()).toBe(422)
      const issuerErr = (await issuerWithoutSecret.json()) as { error?: string }
      expect(issuerErr.error).toBeTruthy()
      expect(await readPersistedConfig(configId)).toEqual(initialRow)

      // 2. Changing clientId without clientSecret returns 422 and leaves everything unchanged
      const clientIdWithoutSecret = await apiRequest(request, 'PUT', `/api/sso/config/${configId}`, {
        token,
        data: {
          clientId: 'client-attacker-13905',
        },
      })
      expect(clientIdWithoutSecret.status()).toBe(422)
      expect(await readPersistedConfig(configId)).toEqual(initialRow)

      // 3. Changing issuer with a whitespace-only clientSecret also returns 422 and changes nothing
      const issuerWhitespaceSecret = await apiRequest(request, 'PUT', `/api/sso/config/${configId}`, {
        token,
        data: {
          issuer: 'https://idp.attacker.example',
          clientSecret: '   ',
        },
      })
      expect(issuerWhitespaceSecret.status()).toBe(422)
      expect(await readPersistedConfig(configId)).toEqual(initialRow)

      // 4. Unrelated edit (plus normalized-equivalent issuer) without clientSecret succeeds and preserves stored secret
      const unrelatedUpdate = await apiRequest(request, 'PUT', `/api/sso/config/${configId}`, {
        token,
        data: {
          name: 'Renamed SSO Config',
          issuer: 'https://ORIGINAL-IDP.EXAMPLE.COM:443/realms/acme/',
          clientId: initialClientId,
          autoLinkByEmail: false,
        },
      })
      expect(unrelatedUpdate.status()).toBe(200)
      const unrelatedBody = (await unrelatedUpdate.json()) as Record<string, unknown>
      expect(unrelatedBody.name).toBe('Renamed SSO Config')
      expect(unrelatedBody.autoLinkByEmail).toBe(false)
      expect(unrelatedBody.hasClientSecret).toBe(true)

      const afterUnrelated = await readPersistedConfig(configId)
      expect(afterUnrelated.name).toBe('Renamed SSO Config')
      expect(afterUnrelated.issuer).toBe(initialIssuer)
      expect(afterUnrelated.client_id).toBe(initialClientId)
      expect(afterUnrelated.client_secret_enc).toBeTruthy()
      expect(afterUnrelated.client_secret_enc).not.toBe('initial-write-only-secret')
      expect(isEncryptedPayloadShape(afterUnrelated.client_secret_enc)).toBe(true)

      // 5. Changing issuer WITH a new non-empty clientSecret succeeds (200) and replaces the stored secret
      const issuerWithNewSecret = await apiRequest(request, 'PUT', `/api/sso/config/${configId}`, {
        token,
        data: {
          issuer: 'https://new-idp.example.com/realms/acme',
          clientSecret: 'fresh-secret-for-new-issuer',
        },
      })
      expect(issuerWithNewSecret.status()).toBe(200)
      const afterIssuerBody = (await issuerWithNewSecret.json()) as Record<string, unknown>
      expect(afterIssuerBody.issuer).toBe('https://new-idp.example.com/realms/acme')
      expect(afterIssuerBody.hasClientSecret).toBe(true)

      const afterIssuerRow = await readPersistedConfig(configId)
      expect(afterIssuerRow.issuer).toBe('https://new-idp.example.com/realms/acme')
      expect(afterIssuerRow.client_secret_enc).toBeTruthy()
      expect(afterIssuerRow.client_secret_enc).not.toBe(initialRow.client_secret_enc)

      // 6. Changing clientId WITH a new non-empty clientSecret succeeds (200) and replaces the stored secret
      const clientIdWithNewSecret = await apiRequest(request, 'PUT', `/api/sso/config/${configId}`, {
        token,
        data: {
          clientId: 'client-rotated-13905',
          clientSecret: 'fresh-secret-for-new-client',
        },
      })
      expect(clientIdWithNewSecret.status()).toBe(200)
      const afterClientBody = (await clientIdWithNewSecret.json()) as Record<string, unknown>
      expect(afterClientBody.clientId).toBe('client-rotated-13905')
      expect(afterClientBody.hasClientSecret).toBe(true)

      const afterClientRow = await readPersistedConfig(configId)
      expect(afterClientRow.client_id).toBe('client-rotated-13905')
      expect(afterClientRow.client_secret_enc).toBeTruthy()
      expect(afterClientRow.client_secret_enc).not.toBe(afterIssuerRow.client_secret_enc)
    } finally {
      await cleanup()
    }
  })
})
