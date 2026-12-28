import { defineFulltextProvider, FulltextProviderError } from '@open-mercato/shared/lib/search/fulltext-provider'
import { requireEnterpriseSearch, scrubSearchProviderError } from '@open-mercato/enterprise-search-kit'
import packageMetadata from '../package.json' with { type: 'json' }
import { azureSearchSettingsSchema } from './settings'

export function createAzureAiSearchProvider() {
  requireEnterpriseSearch()
  const capabilities = {
    supportsPurge: true,
    supportsClearIndex: true,
    supportsRecreateIndex: false,
    supportsListDocumentIds: true,
    supportsListDocumentIdsPage: true,
    supportsGetDocuments: true,
    supportsIndexStats: true,
    supportsEntityCounts: true,
    tenancyModes: ['shared-index', 'per-tenant-index'] as const,
  }

  return defineFulltextProvider({
    ...packageMetadata.openMercato.fulltextDriver,
    contractVersion: 1,
    edition: 'enterprise',
    packageVersion: packageMetadata.version,
    label: 'Azure AI Search',
    fields: [
      'OM_SEARCH_AZURE_ENDPOINT',
      'OM_SEARCH_AZURE_AUTH',
      'OM_SEARCH_AZURE_API_KEY',
      'OM_SEARCH_AZURE_QUERY_API_KEY',
      'OM_SEARCH_AZURE_MANAGED_IDENTITY_CLIENT_ID',
      'OM_SEARCH_AZURE_TENANCY_MODE',
      'OM_SEARCH_AZURE_INDEX_PREFIX',
      'OM_SEARCH_AZURE_AUTO_CREATE_INDEX',
      'OM_SEARCH_AZURE_TIMEOUT_MS',
    ],
    settingsSchema: azureSearchSettingsSchema,
    capabilities,
    async create(input) {
      requireEnterpriseSearch()
      const settings = azureSearchSettingsSchema.safeParse(input)
      if (!settings.success) throw new FulltextProviderError('invalid_settings', { retryable: false })
      try {
        const { createAzureAiSearchDriver } = await import('./driver')
        const driver = await createAzureAiSearchDriver(settings.data)
        capabilities.supportsRecreateIndex = settings.data.tenancyMode === 'per-tenant-index' && settings.data.autoCreateIndex
        return driver
      } catch (error) {
        throw scrubSearchProviderError(error)
      }
    },
  })
}
