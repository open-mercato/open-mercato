import {
  defineEnterpriseFulltextRegistration,
  requireEnterpriseSearch,
} from '@open-mercato/enterprise-search-kit'
import { defineFulltextProvider, FulltextProviderError } from '@open-mercato/shared/lib/search/fulltext-provider'
import packageMetadata from '../package.json' with { type: 'json' }
import { readSettings, settingsFields, settingsSchema, type Settings } from './settings'

export function getFulltextProvider(settings: Settings) {
  requireEnterpriseSearch()
  return defineFulltextProvider({
    contractVersion: 1,
    packageVersion: packageMetadata.version,
    id: packageMetadata.openMercato.fulltextDriver.id,
    edition: 'enterprise',
    label: 'Amazon OpenSearch',
    settingsSchema,
    fields: settingsFields,
    capabilities: {
      supportsPurge: settings.mode === 'managed' || settings.allowServerlessScanPurge,
      supportsClearIndex: settings.mode === 'managed' || settings.allowServerlessScanPurge,
      supportsRecreateIndex: true,
      supportsListDocumentIds: true,
      supportsListDocumentIdsPage: true,
      supportsGetDocuments: true,
      supportsIndexStats: true,
      supportsEntityCounts: true,
      tenancyModes: ['per-tenant-index'],
    },
    async create(input: Settings) {
      requireEnterpriseSearch()
      const validated = settingsSchema.safeParse(input)
      if (!validated.success) throw new FulltextProviderError('invalid_settings', { retryable: false })
      const { createAwsOpenSearchDriver } = await import('./transport')
      return createAwsOpenSearchDriver(validated.data)
    },
    async close(driver) {
      const { closeAwsOpenSearchDriver } = await import('./transport')
      await closeAwsOpenSearchDriver(driver)
    },
  })
}

export function createAwsOpenSearchFulltextRegistration(options?: { settings?: (env?: NodeJS.ProcessEnv) => unknown }) {
  const getSettings = options?.settings ?? ((env?: NodeJS.ProcessEnv) => readSettings(env))
  return defineEnterpriseFulltextRegistration({
    packageMetadata,
    settings: (env) => getSettings(env),
    async load() {
      const parsed = settingsSchema.safeParse(getSettings())
      if (!parsed.success) throw new FulltextProviderError('invalid_settings', { retryable: false })
      return getFulltextProvider(parsed.data)
    },
  })
}
