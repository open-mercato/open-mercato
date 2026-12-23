const mockCollectDiscoveryData = jest.fn()
const mockFindWithDecryption = jest.fn()
const mockFindOneWithDecryption = jest.fn()

jest.mock('../lib/client', () => ({
  createAkeneoClient: jest.fn(() => ({
    collectDiscoveryData: mockCollectDiscoveryData,
  })),
}))
jest.mock('../lib/salesChannelsAvailability', () => ({
  areSalesChannelsAvailable: jest.fn(async () => false),
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => mockFindWithDecryption(...args),
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...args),
}))

import { applyAkeneoEnvPreset, buildAkeneoMappingsFromPreset, readAkeneoEnvPreset } from '../lib/preset'
import { setup as akeneoSetup } from '../setup'

describe('akeneo preset', () => {
  it('reads credentials and optional settings from env', () => {
    const preset = readAkeneoEnvPreset({
      OM_INTEGRATION_AKENEO_API_URL: 'https://example.akeneo.com',
      OM_INTEGRATION_AKENEO_CLIENT_ID: 'client-id',
      OM_INTEGRATION_AKENEO_CLIENT_SECRET: 'client-secret',
      OM_INTEGRATION_AKENEO_USERNAME: 'api-user',
      OM_INTEGRATION_AKENEO_PASSWORD: 'api-pass',
      OM_INTEGRATION_AKENEO_PRODUCT_LOCALE: 'de_DE',
      OM_INTEGRATION_AKENEO_IMPORT_CHANNELS: 'ecommerce, mobile',
      OM_INTEGRATION_AKENEO_PRODUCTS_SETTINGS_JSON: JSON.stringify({
        fieldMap: {
          title: 'marketing_name',
        },
      }),
    })

    expect(preset).not.toBeNull()
    expect(preset?.credentials.apiUrl).toBe('https://example.akeneo.com')
    expect(preset?.productLocale).toBe('de_DE')
    expect(preset?.productChannels).toEqual(['ecommerce', 'mobile'])
    expect(preset?.productsSettingsOverride).toEqual({
      fieldMap: {
        title: 'marketing_name',
      },
    })
  })

  it('builds discovered mappings and applies env overrides', () => {
    const preset = readAkeneoEnvPreset({
      OM_INTEGRATION_AKENEO_API_URL: 'https://example.akeneo.com',
      OM_INTEGRATION_AKENEO_CLIENT_ID: 'client-id',
      OM_INTEGRATION_AKENEO_CLIENT_SECRET: 'client-secret',
      OM_INTEGRATION_AKENEO_USERNAME: 'api-user',
      OM_INTEGRATION_AKENEO_PASSWORD: 'api-pass',
      OM_INTEGRATION_AKENEO_PRODUCT_LOCALE: 'de_DE',
      OM_INTEGRATION_AKENEO_PRODUCT_CHANNEL: 'ecommerce',
      OM_INTEGRATION_AKENEO_IMPORT_ALL_CHANNELS: 'false',
      OM_INTEGRATION_AKENEO_IMPORT_CHANNELS: 'ecommerce',
      OM_INTEGRATION_AKENEO_ATTRIBUTE_FAMILY_FILTER: 'clothing',
      OM_INTEGRATION_AKENEO_PRODUCTS_SETTINGS_JSON: JSON.stringify({
        createMissingChannels: false,
      }),
    })

    if (!preset) {
      throw new Error('Expected preset to be parsed')
    }

    const mappings = buildAkeneoMappingsFromPreset({
      preset,
      discovery: {
        locales: [{ code: 'de_DE', label: 'German', enabled: true }],
        channels: [{ code: 'ecommerce', label: 'Ecommerce', locales: ['de_DE'] }],
        attributes: [
          { code: 'name', type: 'pim_catalog_text', label: 'Name', localizable: true, scopable: false },
          { code: 'description', type: 'pim_catalog_textarea', label: 'Description', localizable: true, scopable: false },
          { code: 'color', type: 'pim_catalog_simpleselect', label: 'Color', localizable: false, scopable: false },
          { code: 'sensor_type', type: 'pim_catalog_simpleselect', label: 'Sensor type', localizable: false, scopable: false },
          { code: 'packshot', type: 'pim_catalog_image', label: 'Packshot', localizable: false, scopable: false },
          { code: 'price', type: 'pim_catalog_price_collection', label: 'Price', localizable: false, scopable: true },
        ],
        families: [{ code: 'clothing', label: 'Clothing', attributeCount: 6 }],
        familyVariants: [{ familyCode: 'clothing', code: 'clothing_by_color', label: 'Clothing by color', axes: ['color'], attributes: ['sensor_type', 'packshot'] }],
      },
      localChannels: [{ code: 'online', name: 'Online' }],
      priceKinds: [{ code: 'regular', title: 'Regular', displayMode: 'money' }],
    })

    expect(mappings.productsMapping.settings?.products?.locale).toBe('de_DE')
    expect(mappings.productsMapping.settings?.products?.channel).toBe('ecommerce')
    expect(mappings.productsMapping.settings?.products?.importAllChannels).toBe(false)
    expect(mappings.productsMapping.settings?.products?.channels).toEqual(['ecommerce'])
    expect(mappings.productsMapping.settings?.products?.createMissingChannels).toBe(false)
    expect(mappings.productsMapping.settings?.products?.fieldMap.title).toBe('name')
    expect(mappings.productsMapping.settings?.products?.customFieldMappings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          attributeCode: 'sensor_type',
          target: 'variant',
        }),
      ]),
    )
    expect(mappings.productsMapping.settings?.products?.mediaMappings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          attributeCode: 'packshot',
          target: 'variant',
        }),
      ]),
    )
    expect(mappings.productsMapping.settings?.products?.priceMappings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          attributeCode: 'price',
          localChannelCode: 'online',
        }),
      ]),
    )
    expect(mappings.productsMapping.settings?.products?.fieldsetMappings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          sourceCode: 'clothing',
          target: 'product',
        }),
        expect.objectContaining({
          sourceCode: 'clothing_by_color',
          target: 'variant',
        }),
      ]),
    )
    expect(mappings.attributesMapping.settings?.attributes?.familyCodeFilter).toEqual(['clothing'])
  })

  it('defaults product and category locale to en_US when env does not override it', () => {
    const preset = readAkeneoEnvPreset({
      OM_INTEGRATION_AKENEO_API_URL: 'https://example.akeneo.com',
      OM_INTEGRATION_AKENEO_CLIENT_ID: 'client-id',
      OM_INTEGRATION_AKENEO_CLIENT_SECRET: 'client-secret',
      OM_INTEGRATION_AKENEO_USERNAME: 'api-user',
      OM_INTEGRATION_AKENEO_PASSWORD: 'api-pass',
    })

    if (!preset) {
      throw new Error('Expected preset to be parsed')
    }

    const mappings = buildAkeneoMappingsFromPreset({
      preset,
      discovery: {
        locales: [{ code: 'de_DE', label: 'German', enabled: true }],
        channels: [{ code: 'ecommerce', label: 'Ecommerce', locales: ['de_DE'] }],
        attributes: [],
        families: [],
        familyVariants: [],
      },
      localChannels: [{ code: 'online', name: 'Online' }],
      priceKinds: [{ code: 'regular', title: 'Regular', displayMode: 'money' }],
    })

    expect(mappings.productsMapping.settings?.products?.locale).toBe('en_US')
    expect(mappings.categoriesMapping.settings?.categories?.locale).toBe('en_US')
  })

  it('keeps backward compatibility with legacy OPENMERCATO_AKENEO aliases', () => {
    const preset = readAkeneoEnvPreset({
      OPENMERCATO_AKENEO_API_URL: 'https://example.akeneo.com',
      OPENMERCATO_AKENEO_CLIENT_ID: 'client-id',
      OPENMERCATO_AKENEO_CLIENT_SECRET: 'client-secret',
      OPENMERCATO_AKENEO_USERNAME: 'api-user',
      OPENMERCATO_AKENEO_PASSWORD: 'api-pass',
    })

    expect(preset).not.toBeNull()
    expect(preset?.credentials.apiUrl).toBe('https://example.akeneo.com')
    expect(preset?.enabled).toBe(true)
  })

  it('honors OM_INTEGRATION_AKENEO_ENABLED and legacy aliases, defaulting to true', () => {
    const baseEnv = {
      OM_INTEGRATION_AKENEO_API_URL: 'https://example.akeneo.com',
      OM_INTEGRATION_AKENEO_CLIENT_ID: 'client-id',
      OM_INTEGRATION_AKENEO_CLIENT_SECRET: 'client-secret',
      OM_INTEGRATION_AKENEO_USERNAME: 'api-user',
      OM_INTEGRATION_AKENEO_PASSWORD: 'api-pass',
    }

    expect(readAkeneoEnvPreset(baseEnv)?.enabled).toBe(true)
    expect(readAkeneoEnvPreset({ ...baseEnv, OM_INTEGRATION_AKENEO_ENABLED: 'false' })?.enabled).toBe(false)
    expect(readAkeneoEnvPreset({ ...baseEnv, OPENMERCATO_AKENEO_ENABLED: '0' })?.enabled).toBe(false)
    expect(readAkeneoEnvPreset({ ...baseEnv, AKENEO_ENABLED: 'no' })?.enabled).toBe(false)
    expect(
      readAkeneoEnvPreset({
        ...baseEnv,
        OM_INTEGRATION_AKENEO_ENABLED: 'true',
        AKENEO_ENABLED: 'false',
      })?.enabled,
    ).toBe(true)
  })

  it('registers the Akeneo env preset only on applyIntegrationPresets, not seedDefaults or onTenantCreated', () => {
    expect(akeneoSetup.seedDefaults).toBeUndefined()
    expect(akeneoSetup.onTenantCreated).toBeUndefined()
    expect(typeof akeneoSetup.applyIntegrationPresets).toBe('function')
  })

  it('passes preset.enabled=false and default true through applyAkeneoEnvPreset to integrationStateService.upsert', async () => {
    const baseEnv = {
      OM_INTEGRATION_AKENEO_API_URL: 'https://example.akeneo.com',
      OM_INTEGRATION_AKENEO_CLIENT_ID: 'client-id',
      OM_INTEGRATION_AKENEO_CLIENT_SECRET: 'client-secret',
      OM_INTEGRATION_AKENEO_USERNAME: 'api-user',
      OM_INTEGRATION_AKENEO_PASSWORD: 'api-pass',
    }
    const scope = { tenantId: 'tenant-1', organizationId: 'org-1' }

    const runWithEnv = async (env: NodeJS.ProcessEnv) => {
      mockCollectDiscoveryData.mockReset().mockResolvedValue({
        locales: [{ code: 'en_US', label: 'English', enabled: true }],
        channels: [{ code: 'ecommerce', label: 'Ecommerce', locales: ['en_US'] }],
        attributes: [],
        families: [],
        familyVariants: [],
      })
      mockFindWithDecryption.mockReset().mockResolvedValue([])
      mockFindOneWithDecryption.mockReset().mockResolvedValue(null)

      const flush = jest.fn().mockResolvedValue(undefined)
      const em = {
        create: jest.fn((_entity: unknown, data: unknown) => data),
        persist: jest.fn(() => ({ flush })),
        flush,
      }
      const credentialsService = {
        getRaw: jest.fn().mockResolvedValue(null),
        save: jest.fn().mockResolvedValue(undefined),
      }
      const integrationStateService = {
        upsert: jest.fn().mockResolvedValue(undefined),
      }

      const result = await applyAkeneoEnvPreset({
        em: em as never,
        credentialsService: credentialsService as never,
        integrationStateService: integrationStateService as never,
        scope,
        env,
      })

      return { result, credentialsService, integrationStateService }
    }

    const disabledRun = await runWithEnv({ ...baseEnv, OM_INTEGRATION_AKENEO_ENABLED: 'false' })
    expect(disabledRun.result).toEqual({ status: 'configured', discoveryApplied: true })
    expect(disabledRun.credentialsService.save).toHaveBeenCalledWith(
      'sync_akeneo',
      expect.objectContaining({ apiUrl: 'https://example.akeneo.com' }),
      scope,
    )
    expect(disabledRun.integrationStateService.upsert).toHaveBeenCalledWith(
      'sync_akeneo',
      { isEnabled: false },
      scope,
    )

    const defaultEnabledRun = await runWithEnv(baseEnv)
    expect(defaultEnabledRun.result).toEqual({ status: 'configured', discoveryApplied: true })
    expect(defaultEnabledRun.integrationStateService.upsert).toHaveBeenCalledWith(
      'sync_akeneo',
      { isEnabled: true },
      scope,
    )
  })
})
