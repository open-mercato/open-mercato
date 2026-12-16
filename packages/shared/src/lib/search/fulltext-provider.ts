import type { z } from 'zod'
import type { FullTextSearchDriver } from './fulltext-types'

export * from './fulltext-types'
export * from './field-policy'

export type FulltextProviderErrorCode =
  | 'not_registered'
  | 'contract_mismatch'
  | 'enterprise_required'
  | 'invalid_settings'
  | 'unavailable'
  | 'timeout'
  | 'auth_failed'
  | 'partial_failure'
  | 'unsupported_operation'

const FULLTEXT_PROVIDER_ERROR_BRAND = Symbol.for('open-mercato.fulltext-provider.error')
const FULLTEXT_MANIFEST_LOADER_KEY = Symbol.for('open-mercato.fulltext-provider.manifest-loader')

export class FulltextProviderError extends Error {
  readonly retryable: boolean
  readonly [FULLTEXT_PROVIDER_ERROR_BRAND] = true

  constructor(readonly code: FulltextProviderErrorCode, options: { retryable: boolean }) {
    super(`Full-text provider: ${code}`)
    this.name = 'FulltextProviderError'
    this.retryable = options.retryable
  }
}

export function isFulltextProviderError(error: unknown): error is FulltextProviderError {
  if (error instanceof FulltextProviderError) return true
  if (typeof error !== 'object' || error === null) return false
  return Reflect.get(error, FULLTEXT_PROVIDER_ERROR_BRAND) === true
    || (Reflect.get(error, 'name') === 'FulltextProviderError' && typeof Reflect.get(error, 'code') === 'string')
}

export type FulltextProviderCapabilities = {
  supportsPurge: boolean
  supportsClearIndex: boolean
  supportsRecreateIndex: boolean
  supportsListDocumentIds: boolean
  supportsListDocumentIdsPage: boolean
  supportsGetDocuments: boolean
  supportsIndexStats: boolean
  supportsEntityCounts: boolean
  tenancyModes: readonly ('per-tenant-index' | 'shared-index' | 'per-tenant-datastore' | 'shared-datastore')[]
}

export type FulltextProviderDefinition<Settings = never> = {
  contractVersion: 1
  packageVersion: string
  id: string
  edition: 'oss' | 'enterprise'
  label: string
  settingsSchema: z.ZodType<Settings>
  fields: readonly string[]
  capabilities: FulltextProviderCapabilities
  create(settings: Settings): FullTextSearchDriver | Promise<FullTextSearchDriver>
  close?(driver: FullTextSearchDriver): void | Promise<void>
}

export function defineFulltextProvider<Settings>(definition: FulltextProviderDefinition<Settings>) {
  return definition
}

export type FulltextProviderRegistration = {
  packageMetadata: {
    name: string
    version: string
    openMercato: { fulltextDriver: { contractVersion: number; id: string; edition: string; legacyAliases?: readonly string[] } }
  }
  load(): Promise<FulltextProviderDefinition<unknown>>
  settings(env?: NodeJS.ProcessEnv): unknown
}

export function defineFulltextProviderRegistration(registration: FulltextProviderRegistration) {
  return registration
}

export type FulltextProviderManifestLoader = () => Promise<{ fulltextProviders: readonly FulltextProviderRegistration[] }>

export function setFulltextProviderManifestLoader(loader: FulltextProviderManifestLoader): void {
  ;(globalThis as Record<PropertyKey, unknown>)[FULLTEXT_MANIFEST_LOADER_KEY] = loader
}

export function readFulltextProviderManifest() {
  const loader = (globalThis as Record<PropertyKey, unknown>)[FULLTEXT_MANIFEST_LOADER_KEY] as FulltextProviderManifestLoader | undefined
  return loader?.()
}
