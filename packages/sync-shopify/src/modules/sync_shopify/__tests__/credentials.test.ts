import { maskSecretCredentials, mergeMaskedSecretCredentials, MASKED_SECRET_VALUE } from '@open-mercato/core/modules/integrations/lib/credentials-masking'
import { integration } from '../integration'

const scope = { shopDomain: 'example.myshopify.com' }
const legacyToken = 'synthetic-legacy-token'
const legacyCredentials = { ...scope, accessToken: legacyToken }

describe('Shopify credential masking', () => {
  it.each([
    legacyCredentials,
    { ...legacyCredentials, clientId: 'example-client', clientSecret: 'synthetic-client-secret' },
  ])('masks a stored legacy access token when reading credentials', (credentials) => {
    const masked = maskSecretCredentials(integration.credentials, credentials)

    expect(masked.credentials.accessToken).toBe(MASKED_SECRET_VALUE)
    expect(masked.secretFieldsConfigured.accessToken).toBe(true)
    expect(JSON.stringify(masked)).not.toContain(legacyToken)
  })

  it('preserves, replaces and clears a stored token through the usual save contract', () => {
    expect(mergeMaskedSecretCredentials(integration.credentials, scope, legacyCredentials, ['accessToken'])).toEqual(legacyCredentials)
    expect(mergeMaskedSecretCredentials(integration.credentials, { ...scope, accessToken: MASKED_SECRET_VALUE }, legacyCredentials)).toEqual(legacyCredentials)
    expect(mergeMaskedSecretCredentials(integration.credentials, { ...scope, accessToken: 'replacement' }, legacyCredentials)).toEqual({
      ...scope,
      accessToken: 'replacement',
    })
    expect(mergeMaskedSecretCredentials(integration.credentials, scope, legacyCredentials)).toEqual(scope)

    const cleared = mergeMaskedSecretCredentials(integration.credentials, { ...scope, accessToken: '' }, legacyCredentials)
    expect(cleared).toEqual({ ...scope, accessToken: '' })
    const maskedAfterClear = maskSecretCredentials(integration.credentials, cleared)
    expect(maskedAfterClear.credentials).toEqual(scope)
    expect(maskedAfterClear.secretFieldsConfigured.accessToken).toBe(false)
  })
})
