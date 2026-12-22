import { defineFulltextProvider, type FullTextSearchDriver } from '@open-mercato/shared/lib/search/fulltext-provider'
import { requireEnterpriseSearch, scrubSearchProviderError } from '@open-mercato/enterprise-search-kit'
import metadata from '../package.json' with { type: 'json' }
import { createDriver, scanEnabled } from './driver'
import { environmentFields, invalidSettings, readKeyFile, settingsSchema, type VertexSettings } from './settings'

const closeDrivers = new WeakMap<FullTextSearchDriver, () => Promise<void>>()

export async function createVertexFulltextDriver(input: unknown): Promise<FullTextSearchDriver> {
  requireEnterpriseSearch()
  const parsed = settingsSchema.safeParse(input)
  if (!parsed.success) throw invalidSettings()
  const settings = parsed.data
  const credentials = settings.keyFile ? await readKeyFile(settings.keyFile) : undefined
  try {
    const { v1 } = await import('@google-cloud/discoveryengine')
    const apiEndpoint = settings.location === 'global'
      ? 'discoveryengine.googleapis.com'
      : `${settings.location}-discoveryengine.googleapis.com`
    const options = { apiEndpoint, credentials, projectId: settings.projectId }
    const clients = {
      documents: new v1.DocumentServiceClient(options),
      search: new v1.SearchServiceClient(options),
      stores: new v1.DataStoreServiceClient(options),
    }
    const driver = createDriver(settings, clients)
    closeDrivers.set(driver, async () => {
      try {
        await Promise.all(Object.values(clients).map((client) => client.close()))
      } catch (error) {
        throw scrubSearchProviderError(error)
      }
    })
    return driver
  } catch (error) {
    throw scrubSearchProviderError(error)
  }
}

export function createVertexFulltextDefinition(settings: VertexSettings) {
  requireEnterpriseSearch()
  return defineFulltextProvider({
    ...metadata.openMercato.fulltextDriver,
    contractVersion: 1,
    edition: 'enterprise',
    packageVersion: metadata.version,
    label: 'Google Cloud Vertex AI Search',
    settingsSchema,
    fields: Object.values(environmentFields),
    capabilities: {
      supportsPurge: scanEnabled(settings),
      supportsClearIndex: scanEnabled(settings),
      supportsRecreateIndex: false,
      supportsListDocumentIds: false,
      supportsListDocumentIdsPage: true,
      supportsGetDocuments: true,
      supportsIndexStats: false,
      supportsEntityCounts: false,
      tenancyModes: ['shared-datastore', 'per-tenant-datastore'],
    },
    create: createVertexFulltextDriver,
    close: (driver) => closeDrivers.get(driver)?.(),
  })
}
