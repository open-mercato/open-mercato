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

export class FulltextProviderError extends Error {
  readonly retryable: boolean

  constructor(readonly code: FulltextProviderErrorCode, options: { retryable: boolean }) {
    super(`Full-text provider: ${code}`)
    this.name = 'FulltextProviderError'
    this.retryable = options.retryable
  }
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
