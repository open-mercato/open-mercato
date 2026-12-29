import { asFunction, type AwilixContainer } from 'awilix'
import { registerDeferredShutdownHook } from '@open-mercato/shared/lib/runtime/deferred-shutdown'
import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'
import {
  FulltextProviderError,
  isFulltextProviderError,
  defineFulltextProviderRegistration,
  readFulltextProviderManifest,
  setFulltextProviderManifestLoader,
  type FulltextProviderCapabilities,
  type FulltextProviderRegistration,
  type FulltextProviderDefinition,
  type FullTextSearchDriver,
} from '@open-mercato/shared/lib/search/fulltext-provider'
import packageMetadata from '@open-mercato/fulltext-meilisearch/package.json' with { type: 'json' }
import { reportSearchError } from '../lib/debug'

export * from '@open-mercato/shared/lib/search/fulltext-provider'

const stockId = 'open-mercato/meilisearch'
const LEGACY_FULLTEXT_SELECTION_KEY = Symbol.for('open-mercato.fulltext-provider.legacy-selection')

function parseTimeoutMs(raw: string | undefined): number | undefined {
  const trimmed = raw?.trim()
  if (!trimmed) return undefined
  return Number(trimmed)
}

const stockRegistration = defineFulltextProviderRegistration({
  packageMetadata,
  load: () => import('@open-mercato/fulltext-meilisearch').then(({ fulltextProvider }) => fulltextProvider),
  settings: (env = process.env) => ({
    host: env.MEILISEARCH_HOST?.trim(),
    apiKey: env.MEILISEARCH_API_KEY?.trim() || undefined,
    indexPrefix: env.MEILISEARCH_INDEX_PREFIX?.trim() || undefined,
    timeoutMs: parseTimeoutMs(env.MEILISEARCH_REQUEST_TIMEOUT_MS),
    taskTimeoutMs: parseTimeoutMs(env.MEILISEARCH_TASK_TIMEOUT_MS),
  }),
})

function getLegacySelection(): Promise<ActiveFulltextProvider | null> | undefined {
  return (globalThis as Record<PropertyKey, unknown>)[LEGACY_FULLTEXT_SELECTION_KEY] as
    | Promise<ActiveFulltextProvider | null>
    | undefined
}

function setLegacySelection(selection: Promise<ActiveFulltextProvider | null> | undefined): void {
  ;(globalThis as Record<PropertyKey, unknown>)[LEGACY_FULLTEXT_SELECTION_KEY] = selection
}

function assertDriverCapabilitiesMatch(capabilities: FulltextProviderCapabilities, driver: FullTextSearchDriver): void {
  const missing =
    (capabilities.supportsClearIndex && typeof driver.clearIndex !== 'function')
    || (capabilities.supportsRecreateIndex && typeof driver.recreateIndex !== 'function')
    || (capabilities.supportsPurge
      && typeof driver.purge !== 'function'
      && typeof driver.listDocumentIds !== 'function'
      && typeof driver.listDocumentIdsPage !== 'function')
    || (capabilities.supportsListDocumentIds && typeof driver.listDocumentIds !== 'function')
    || (capabilities.supportsListDocumentIdsPage && typeof driver.listDocumentIdsPage !== 'function')
    || (capabilities.supportsGetDocuments && typeof driver.getDocuments !== 'function')
    || (capabilities.supportsIndexStats && typeof driver.getIndexStats !== 'function')
    || (capabilities.supportsEntityCounts && typeof driver.getEntityCounts !== 'function')
  if (missing) {
    throw new FulltextProviderError('contract_mismatch', { retryable: false })
  }
}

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
  const aliases = new Map<string, string>()
  for (const registration of registrations) {
    const metadata = registration?.packageMetadata?.openMercato?.fulltextDriver
    const packageName = registration?.packageMetadata?.name
    if (!metadata || !/^[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9-]*$/.test(metadata.id)
      || metadata.contractVersion !== 1 || !registration.packageMetadata.version
      || typeof packageName !== 'string' || !packageName.trim()
      || !['oss', 'enterprise'].includes(metadata.edition) || available.has(metadata.id)
      || aliases.has(metadata.id)
      || (metadata.id.startsWith('open-mercato/') && !packageName.startsWith('@open-mercato/'))
      || (metadata.id === stockId && (packageName !== packageMetadata.name || metadata.edition !== 'oss'))) {
      throw new FulltextProviderError('contract_mismatch', { retryable: false })
    }
    available.set(metadata.id, registration)
    for (const rawAlias of metadata.legacyAliases ?? []) {
      const alias = typeof rawAlias === 'string' ? rawAlias.trim() : ''
      if (!alias || available.has(alias) || aliases.has(alias)) {
        throw new FulltextProviderError('contract_mismatch', { retryable: false })
      }
      aliases.set(alias, metadata.id)
    }
  }

  const explicit = env.FULLTEXT_DRIVER?.trim()
  const resolvedAlias = explicit ? (aliases.get(explicit) ?? (explicit === 'meilisearch' ? stockId : explicit)) : null
  const id = resolvedAlias || (env.MEILISEARCH_HOST?.trim() ? stockId : null)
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
    assertDriverCapabilitiesMatch(definition.capabilities, driver)
    return { definition, driver, source: explicit ? 'explicit' : 'legacy', probe: createHealthProbe(driver) }
  } catch (error) {
    if (isFulltextProviderError(error)) throw error
    throw new FulltextProviderError('unavailable', { retryable: true })
  }
}

export async function prepareFulltextProvider(): Promise<ActiveFulltextProvider | null> {
  const existing = getLegacySelection()
  if (existing) {
    setLegacySelection(undefined)
    return existing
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

export function prepareLegacyFulltextProvider(): Promise<ActiveFulltextProvider | null> {
  if (!process.env.FULLTEXT_DRIVER?.trim() && !process.env.MEILISEARCH_HOST?.trim()) {
    return Promise.resolve(null)
  }
  let current = getLegacySelection()
  if (!current) {
    current = (async () => {
      const manifest = await readFulltextProviderManifest()
      return resolveFulltextProvider(manifest?.fulltextProviders ?? [])
    })().catch((error: unknown) => {
      setLegacySelection(undefined)
      throw error
    })
    setLegacySelection(current)
    registerDeferredShutdownHook('legacy-fulltext-provider', async () => {
      const activePromise = getLegacySelection()
      setLegacySelection(undefined)
      const active = await activePromise
      if (active) await active.definition.close?.(active.driver)
    })
  }
  return current
}

function createHealthProbe(driver: FullTextSearchDriver): ActiveFulltextProvider['probe'] {
  let expiresAt = 0
  let pending: ReturnType<ActiveFulltextProvider['probe']> | undefined
  return () => {
    if (pending && Date.now() < expiresAt) return pending
    expiresAt = Date.now() + 15_000
    pending = new Promise((resolve) => {
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        reportSearchError(
          'FulltextProviderProbe',
          new FulltextProviderError('timeout', { retryable: true }),
          'search.fulltext_health_probe_timeout',
        )
        resolve({ status: 'unavailable', reasonCode: 'timeout' })
      }, 3_000)
      timer.unref?.()
      Promise.resolve().then(() => driver.isHealthy()).then(
        (ready) => {
          if (settled) return
          settled = true
          resolve(ready ? { status: 'ready', reasonCode: null } : { status: 'unavailable', reasonCode: 'unavailable' })
        },
        (error) => {
          if (settled) return
          settled = true
          const reasonCode = isFulltextProviderError(error) && (error.code === 'auth_failed' || error.code === 'timeout')
            ? error.code
            : 'unavailable'
          reportSearchError('FulltextProviderProbe', error, 'search.fulltext_health_probe_failed')
          resolve({ status: 'unavailable', reasonCode })
        },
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
