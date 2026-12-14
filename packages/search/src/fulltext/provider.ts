import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'
import {
  FulltextProviderError,
  type FulltextProviderDefinition,
  type FullTextSearchDriver,
} from '@open-mercato/shared/lib/search/fulltext-provider'
import packageMetadata from '@open-mercato/fulltext-meilisearch/package.json' with { type: 'json' }

export * from '@open-mercato/shared/lib/search/fulltext-provider'

export type FulltextProviderRegistration = {
  packageMetadata: {
    version: string
    openMercato: { fulltextDriver: { contractVersion: number; id: string; edition: string; legacyAliases?: readonly string[] } }
  }
  load(): Promise<FulltextProviderDefinition<unknown>>
  settings(): unknown
}

export function defineFulltextProviderRegistration(registration: FulltextProviderRegistration) {
  return registration
}

const stockId = 'open-mercato/meilisearch'
const stockRegistration = defineFulltextProviderRegistration({
  packageMetadata,
  load: () => import('@open-mercato/fulltext-meilisearch').then(({ fulltextProvider }) => fulltextProvider),
  settings: () => ({
    host: process.env.MEILISEARCH_HOST,
    apiKey: process.env.MEILISEARCH_API_KEY,
    indexPrefix: process.env.MEILISEARCH_INDEX_PREFIX,
    timeoutMs: process.env.MEILISEARCH_REQUEST_TIMEOUT_MS === undefined
      ? undefined
      : Number.parseInt(process.env.MEILISEARCH_REQUEST_TIMEOUT_MS, 10) || undefined,
  }),
})

export type ActiveFulltextProvider = {
  definition: FulltextProviderDefinition<unknown>
  driver: FullTextSearchDriver
  source: 'legacy' | 'explicit'
}

export async function resolveFulltextProvider(
  registrations: readonly FulltextProviderRegistration[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<ActiveFulltextProvider | null> {
  const available = new Map<string, FulltextProviderRegistration>()
  for (const registration of registrations) {
    const metadata = registration?.packageMetadata?.openMercato?.fulltextDriver
    if (!metadata || !/^[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9-]*$/.test(metadata.id)
      || metadata.contractVersion !== 1 || !registration.packageMetadata.version
      || !['oss', 'enterprise'].includes(metadata.edition) || available.has(metadata.id)
      || (metadata.id === stockId && registration.packageMetadata.openMercato.fulltextDriver.edition !== 'oss')) {
      throw new FulltextProviderError('contract_mismatch', { retryable: false })
    }
    available.set(metadata.id, registration)
  }

  const explicit = env.FULLTEXT_DRIVER?.trim()
  const id = explicit === 'meilisearch' ? stockId : explicit || (env.MEILISEARCH_HOST ? stockId : null)
  if (!id) return null
  const registration = available.get(id) ?? (id === stockId ? stockRegistration : undefined)
  if (!registration) throw new FulltextProviderError('not_registered', { retryable: false })
  const metadata = registration.packageMetadata.openMercato.fulltextDriver
  if (metadata.edition === 'enterprise' && !parseBooleanWithDefault(env.OM_ENABLE_ENTERPRISE_MODULES, false)) {
    throw new FulltextProviderError('enterprise_required', { retryable: false })
  }

  try {
    const definition = await registration.load()
    if (definition.id !== id || definition.edition !== metadata.edition
      || definition.contractVersion !== metadata.contractVersion
      || definition.packageVersion !== registration.packageMetadata.version) {
      throw new FulltextProviderError('contract_mismatch', { retryable: false })
    }
    const settings = definition.settingsSchema.safeParse(registration.settings())
    if (!settings.success) throw new FulltextProviderError('invalid_settings', { retryable: false })
    const driver = await definition.create(settings.data)
    return { definition, driver, source: explicit ? 'explicit' : 'legacy' }
  } catch (error) {
    if (error instanceof FulltextProviderError) throw error
    throw new FulltextProviderError('unavailable', { retryable: true })
  }
}

type FulltextProviderManifestLoader = () => Promise<{ fulltextProviders: readonly FulltextProviderRegistration[] }>
let loadManifest: FulltextProviderManifestLoader | undefined

export function setFulltextProviderManifestLoader(loader: FulltextProviderManifestLoader): void {
  loadManifest = loader
}

export async function prepareFulltextProvider(): Promise<ActiveFulltextProvider | null> {
  const manifest = await loadManifest?.()
  return resolveFulltextProvider(manifest?.fulltextProviders ?? [])
}
