import {
  DEFAULT_SEARCH_TOKEN_PROVIDER_ID,
  SEARCH_TOKEN_PROVIDER_CONTRACT_VERSION,
  SearchTokenProviderError,
  defineSearchTokenProvider,
  defineSearchTokenProviderRegistration,
  getActiveSearchTokenProvider,
  getPreparedSearchTokenProviderId,
  isSearchTokenProviderError,
  prepareSearchTokenProvider,
  registerDefaultSearchTokenProviderFactory,
  resetSearchTokenProviderRegistryForTests,
  setSearchTokenProviderManifestLoader,
  setSearchTokenProviderRegistrations,
  validateSearchTokenProviderRegistrations,
  type SearchTokenProviderDefinition,
  type SearchTokenProviderWithPostgresSupport,
} from '../tokenProvider'

function makeFakeProvider(id: string = DEFAULT_SEARCH_TOKEN_PROVIDER_ID): SearchTokenProviderWithPostgresSupport {
  return {
    id,
    contractVersion: SEARCH_TOKEN_PROVIDER_CONTRACT_VERSION,
  } as unknown as SearchTokenProviderWithPostgresSupport
}

function makeFakeDefinition(
  overrides: Partial<SearchTokenProviderDefinition<Record<string, never>>> = {},
): SearchTokenProviderDefinition<Record<string, never>> {
  return defineSearchTokenProvider({
    contractVersion: SEARCH_TOKEN_PROVIDER_CONTRACT_VERSION,
    id: DEFAULT_SEARCH_TOKEN_PROVIDER_ID,
    edition: 'oss',
    packageVersion: '0.11.0',
    settingsSchema: {
      safeParse: (input: unknown) => {
        if (input === undefined || (typeof input === 'object' && input !== null && !Array.isArray(input) && Object.keys(input).length === 0)) {
          return { success: true, data: {} as Record<string, never> }
        }
        return { success: false, error: { issues: [{ path: [], code: 'unrecognized_keys' }] } }
      },
    },
    create: () => makeFakeProvider(),
    ...overrides,
  })
}

const VALID_PKG = {
  name: '@open-mercato/search-token-provider-postgres',
  version: '0.11.0',
  openMercato: {
    searchTokenProvider: {
      contractVersion: 1,
      id: 'open-mercato/postgres',
      edition: 'oss',
    },
  },
}

describe('search tokenProvider contract & registry', () => {
  beforeEach(() => {
    resetSearchTokenProviderRegistryForTests({ preserveDefaultFactory: false })
  })

  it('validates registration metadata and rejects reserved namespace for third-party packages', () => {
    const reg = defineSearchTokenProviderRegistration({
      packageMetadata: VALID_PKG,
      load: async () => makeFakeDefinition(),
    })
    expect(reg.id).toBe('open-mercato/postgres')
    expect(reg.edition).toBe('oss')
    expect(reg.packageName).toBe('@open-mercato/search-token-provider-postgres')
    expect(reg.packageVersion).toBe('0.11.0')

    expect(() =>
      defineSearchTokenProviderRegistration({
        packageMetadata: {
          ...VALID_PKG,
          name: 'acme-search-tokens',
        },
        load: async () => makeFakeDefinition(),
      }),
    ).toThrow(SearchTokenProviderError)

    try {
      defineSearchTokenProviderRegistration({
        packageMetadata: {
          ...VALID_PKG,
          name: 'acme-search-tokens',
        },
        load: async () => makeFakeDefinition(),
      })
    } catch (error) {
      expect(isSearchTokenProviderError(error)).toBe(true)
      expect((error as SearchTokenProviderError).code).toBe('reserved_id')
    }
  })

  it('rejects duplicate ids, incompatible contractVersion, and malformed manifests', () => {
    const reg = defineSearchTokenProviderRegistration({
      packageMetadata: VALID_PKG,
      load: async () => makeFakeDefinition(),
    })
    expect(() => validateSearchTokenProviderRegistrations([reg, reg])).toThrow(SearchTokenProviderError)

    expect(() =>
      defineSearchTokenProviderRegistration({
        packageMetadata: {
          name: '@open-mercato/search-token-provider-postgres',
          openMercato: { searchTokenProvider: { contractVersion: 2, id: 'open-mercato/postgres', edition: 'oss' } },
        },
        load: async () => makeFakeDefinition(),
      }),
    ).toThrow(SearchTokenProviderError)
  })

  it('prepares a valid registered provider and exposes it as active', async () => {
    const fakeProvider = makeFakeProvider()
    const def = makeFakeDefinition({ create: () => fakeProvider })
    const reg = defineSearchTokenProviderRegistration({
      packageMetadata: VALID_PKG,
      load: async () => def,
    })
    setSearchTokenProviderManifestLoader(async () => ({ searchTokenProviders: [reg] }))

    const prepared = await prepareSearchTokenProvider()
    expect(prepared).toBe(fakeProvider)
    expect(getActiveSearchTokenProvider()).toBe(fakeProvider)
    expect(getPreparedSearchTokenProviderId()).toBe('open-mercato/postgres')
  })

  it('fails closed without falling back to default after a misconfigured registration fails', async () => {
    const defaultProvider = makeFakeProvider('open-mercato/postgres')
    registerDefaultSearchTokenProviderFactory(() => defaultProvider)

    const badReg = defineSearchTokenProviderRegistration({
      packageMetadata: VALID_PKG,
      load: async () => makeFakeDefinition({ packageVersion: '9.9.9' }),
    })
    setSearchTokenProviderRegistrations([badReg])

    await expect(prepareSearchTokenProvider()).rejects.toMatchObject({
      name: 'SearchTokenProviderError',
      code: 'descriptor_mismatch',
    })
    expect(() => getActiveSearchTokenProvider()).toThrow(SearchTokenProviderError)
  })

  it('rejects unknown provider ids and invalid settings', async () => {
    const unknownReg = defineSearchTokenProviderRegistration({
      packageMetadata: {
        name: '@acme/search-token-custom',
        version: '1.0.0',
        openMercato: {
          searchTokenProvider: { contractVersion: 1, id: 'acme/custom', edition: 'oss' },
        },
      },
      load: async () => makeFakeDefinition({ id: 'acme/custom', packageVersion: '1.0.0' }),
    })
    setSearchTokenProviderRegistrations([unknownReg])
    await expect(prepareSearchTokenProvider()).rejects.toMatchObject({
      code: 'not_registered',
    })

    resetSearchTokenProviderRegistryForTests({ preserveDefaultFactory: false })
    const badSettingsReg = defineSearchTokenProviderRegistration({
      packageMetadata: VALID_PKG,
      load: async () => makeFakeDefinition(),
      settings: () => ({ secretKey: 'must-not-echo' }),
    })
    setSearchTokenProviderRegistrations([badSettingsReg])
    await expect(prepareSearchTokenProvider()).rejects.toMatchObject({
      code: 'invalid_settings',
    })
  })

  it('falls back to the registered compatibility default when no app manifest is configured', () => {
    const defaultProvider = makeFakeProvider()
    registerDefaultSearchTokenProviderFactory(() => defaultProvider)
    expect(getActiveSearchTokenProvider()).toBe(defaultProvider)
  })
})
