import { asFunction, type AwilixContainer } from 'awilix'
import { registerDeferredShutdownHook } from '@open-mercato/shared/lib/runtime/deferred-shutdown'
import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'
import {
  FulltextProviderError,
  defineFulltextProviderRegistration,
  readFulltextProviderManifest,
  setFulltextProviderManifestLoader,
  type FulltextProviderRegistration,
  type FulltextProviderDefinition,
  type FullTextSearchDriver,
} from '@open-mercato/shared/lib/search/fulltext-provider'
import packageMetadata from '@open-mercato/fulltext-meilisearch/package.json' with { type: 'json' }

export * from '@open-mercato/shared/lib/search/fulltext-provider'

const stockId = 'open-mercato/meilisearch'
const stockRegistration = defineFulltextProviderRegistration({
  packageMetadata,
  load: () => import('@open-mercato/fulltext-meilisearch').then(({ fulltextProvider }) => fulltextProvider),
  settings: (env = process.env) => ({
    host: env.MEILISEARCH_HOST,
    apiKey: env.MEILISEARCH_API_KEY,
    indexPrefix: env.MEILISEARCH_INDEX_PREFIX,
    timeoutMs: env.MEILISEARCH_REQUEST_TIMEOUT_MS === undefined
      ? undefined
      : Number.parseInt(env.MEILISEARCH_REQUEST_TIMEOUT_MS, 10) || undefined,
  }),
})

export type ActiveFulltextProvider = {
  definition: FulltextProviderDefinition<unknown>
  driver: FullTextSearchDriver
  source: 'legacy' | 'explicit'
  probe(): Promise<{ status: 'ready' | 'unavailable'; reasonCode: 'unavailable' | 'timeout' | 'auth_failed' | null }>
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
      || (metadata.id === stockId && (registration.packageMetadata.name !== packageMetadata.name || metadata.edition !== 'oss'))) {
      throw new FulltextProviderError('contract_mismatch', { retryable: false })
    }
    available.set(metadata.id, registration)
  }

  const explicit = env.FULLTEXT_DRIVER?.trim()
  const id = explicit === 'meilisearch' ? stockId : explicit || (env.MEILISEARCH_HOST?.trim() ? stockId : null)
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
    const settings = definition.settingsSchema.safeParse(registration.settings(env))
    if (!settings.success) throw new FulltextProviderError('invalid_settings', { retryable: false })
    const driver = await definition.create(settings.data)
    return { definition, driver, source: explicit ? 'explicit' : 'legacy', probe: createHealthProbe(driver) }
  } catch (error) {
    if (error instanceof FulltextProviderError) throw error
    throw new FulltextProviderError('unavailable', { retryable: true })
  }
}

export async function prepareFulltextProvider(): Promise<ActiveFulltextProvider | null> {
  if (legacySelection) {
    const current = legacySelection
    legacySelection = undefined
    return current
  }
  const manifest = await readFulltextProviderManifest()
  return resolveFulltextProvider(manifest?.fulltextProviders ?? [])
}

export async function initializeFulltextProviders(
  registrations: readonly FulltextProviderRegistration[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<ActiveFulltextProvider | null> {
  setFulltextProviderManifestLoader(async () => ({ fulltextProviders: registrations }))
  if (env !== process.env) {
    return resolveFulltextProvider(registrations, env)
  }
  if (!env.FULLTEXT_DRIVER?.trim() && !env.MEILISEARCH_HOST?.trim()) {
    return resolveFulltextProvider(registrations, env)
  }
  return prepareLegacyFulltextProvider()
}

let legacySelection: Promise<ActiveFulltextProvider | null> | undefined

export function prepareLegacyFulltextProvider(): Promise<ActiveFulltextProvider | null> {
  if (!process.env.FULLTEXT_DRIVER?.trim() && !process.env.MEILISEARCH_HOST?.trim()) {
    return Promise.resolve(null)
  }
  if (!legacySelection) {
    legacySelection = (async () => {
      const manifest = await readFulltextProviderManifest()
      return resolveFulltextProvider(manifest?.fulltextProviders ?? [])
    })().catch((error: unknown) => {
      legacySelection = undefined
      throw error
    })
    registerDeferredShutdownHook('legacy-fulltext-provider', async () => {
      const current = legacySelection
      legacySelection = undefined
      const active = await current
      if (active) await active.definition.close?.(active.driver)
    })
  }
  return legacySelection
}

function createHealthProbe(driver: FullTextSearchDriver): ActiveFulltextProvider['probe'] {
  let expiresAt = 0
  let pending: ReturnType<ActiveFulltextProvider['probe']> | undefined
  return () => {
    if (pending && Date.now() < expiresAt) return pending
    expiresAt = Date.now() + 15_000
    pending = new Promise((resolve) => {
      const timer = setTimeout(() => resolve({ status: 'unavailable', reasonCode: 'timeout' }), 3_000)
      Promise.resolve().then(() => driver.isHealthy()).then(
        (ready) => resolve(ready ? { status: 'ready', reasonCode: null } : { status: 'unavailable', reasonCode: 'unavailable' }),
        (error) => resolve({
          status: 'unavailable',
          reasonCode: error instanceof FulltextProviderError && (error.code === 'auth_failed' || error.code === 'timeout')
            ? error.code
            : 'unavailable',
        }),
      ).finally(() => clearTimeout(timer))
    })
    return pending
  }
}

export function registerFulltextProviderLifecycle(container: AwilixContainer, active: ActiveFulltextProvider | null): void {
  container.register({
    activeFulltextProvider: asFunction(() => active).singleton().disposer(async (selection) => {
      if (selection) await selection.definition.close?.(selection.driver)
    }),
  })
  container.resolve('activeFulltextProvider')
}

export async function describeActiveFulltextProvider(active: ActiveFulltextProvider) {
  const { definition, source } = active
  return {
    activeDriver: {
      id: definition.id,
      label: definition.label,
      capabilities: definition.capabilities,
      ...await active.probe(),
    },
    selection: { source },
    drivers: [{
      id: definition.id,
      label: definition.label,
      settings: definition.fields.map((name) => ({ name, set: Boolean(process.env[name]?.trim()) })),
    }],
  }
}
