import {
  CredentialsEncryptionUnavailableError,
  type CredentialsService,
} from '@open-mercato/core/modules/integrations/lib/credentials-service'
import type { IntegrationStateService } from '@open-mercato/core/modules/integrations/lib/state-service'
import { applyShopifyEnvPreset, readShopifyEnvPreset } from '../lib/preset'

describe('readShopifyEnvPreset', () => {
  it('returns null until both required variables are set', () => {
    expect(readShopifyEnvPreset({})).toBeNull()
    expect(readShopifyEnvPreset({
      OM_INTEGRATION_SHOPIFY_SHOP_DOMAIN: 'demo.myshopify.com',
      OM_INTEGRATION_SHOPIFY_CLIENT_ID: 'client-id',
      OM_INTEGRATION_SHOPIFY_CLIENT_SECRET: 'client-secret',
    })).toMatchObject({
      shopDomain: 'demo.myshopify.com',
      clientId: 'client-id',
      clientSecret: 'client-secret',
      apiVersion: '2026-07',
      force: false,
    })
  })
})

describe('applyShopifyEnvPreset over credentials no key opens (D19)', () => {
  const env = {
    OM_INTEGRATION_SHOPIFY_SHOP_DOMAIN: 'demo.myshopify.com',
    OM_INTEGRATION_SHOPIFY_CLIENT_ID: 'client-id',
    OM_INTEGRATION_SHOPIFY_CLIENT_SECRET: 'client-secret',
  }
  const scope = { tenantId: 'tenant-1', organizationId: 'org-1' }

  function services() {
    const save = jest.fn(async () => undefined)
    const getRaw = jest.fn().mockRejectedValue(new CredentialsEncryptionUnavailableError('tenant-1', 'undecryptable'))
    return {
      save,
      credentialsService: { getRaw, save } as unknown as CredentialsService,
      integrationStateService: { upsert: jest.fn(async () => undefined) } as unknown as IntegrationStateService,
    }
  }

  it('skips without force and leaves the blob unchanged', async () => {
    const { save, credentialsService, integrationStateService } = services()

    await expect(applyShopifyEnvPreset({ credentialsService, integrationStateService, scope, env }))
      .resolves.toMatchObject({ status: 'skipped' })
    expect(save).not.toHaveBeenCalled()
  })

  it('fails under force with a message naming the integration instead of saving', async () => {
    const { save, credentialsService, integrationStateService } = services()

    await expect(applyShopifyEnvPreset({ credentialsService, integrationStateService, scope, env, force: true }))
      .rejects.toThrow(/^\[internal\] The stored sync_shopify credentials cannot be opened/)
    expect(save).not.toHaveBeenCalled()
  })
})
