import type { VectorDriver, VectorDriverId } from '../types'

export const VECTOR_STORE_PROVIDER_CONTRACT_VERSION = 1 as const
export const DEFAULT_VECTOR_STORE_PROVIDER_ID = 'open-mercato/pgvector' as const
export const VECTOR_STORE_PROVIDER_ENV = 'VECTOR_STORE_PROVIDER' as const

export type VectorStoreProviderId = `${string}/${string}`

export type VectorStoreProviderEdition = 'oss' | 'enterprise'

export type VectorStoreHealthStatusState = 'checking' | 'ready' | 'unavailable'

export type VectorStoreSelectionMode = 'default' | 'explicit'

export type VectorStoreCapabilityName =
  | 'indexDocFilter'
  | 'accessTerms'
  | 'list'
  | 'count'
  | 'purge'
  | 'removeOrphans'
  | 'tableDimension'
  | 'deleteForPrivacy'

export type VectorStoreCapabilities = {
  readonly indexDocFilter: boolean
  readonly accessTerms: boolean
  readonly list: boolean
  readonly count: boolean
  readonly purge: boolean
  readonly removeOrphans: boolean
  readonly tableDimension: boolean
  readonly deleteForPrivacy: boolean
}

export type VectorStoreConfigFieldDescriptor = {
  readonly name: string
  readonly set: boolean
  readonly hint: string
  readonly required?: boolean
}

export type VectorStoreHealthSnapshot = {
  readonly status: VectorStoreHealthStatusState
  readonly reasonCode: string | null
}

export type VectorStoreActiveDescriptor = {
  readonly id: VectorStoreProviderId
  readonly label: string
  readonly status: VectorStoreHealthStatusState
  readonly reasonCode: string | null
  readonly capabilities: VectorStoreCapabilities
}

export type VectorStoreRegisteredDescriptor = {
  readonly id: VectorStoreProviderId
  readonly label: string
  readonly driverId: VectorDriverId
  readonly packageName: string
  readonly configured: boolean
  readonly qualified: boolean
  readonly status: VectorStoreHealthStatusState
  readonly reasonCode: string | null
  readonly capabilities: VectorStoreCapabilities
  readonly envVars: ReadonlyArray<VectorStoreConfigFieldDescriptor>
}

export type VectorStoreProviderErrorCode =
  | 'invalid_registration'
  | 'duplicate_id'
  | 'reserved_id'
  | 'incompatible_contract'
  | 'descriptor_mismatch'
  | 'invalid_configuration'
  | 'invalid_settings'
  | 'not_registered'
  | 'unqualified_provider'
  | 'enterprise_required'
  | 'load_failed'
  | 'unavailable'
  | 'unsupported_operation'
  | 'timeout'

export type VectorStoreProviderSettingsIssue = {
  readonly path: ReadonlyArray<PropertyKey>
  readonly code: string
}

function defaultVectorStoreErrorMessage(
  code: VectorStoreProviderErrorCode,
  context?: { providerId?: string; packageName?: string; capability?: VectorStoreCapabilityName },
): string {
  const target = context?.providerId ?? context?.packageName
  const suffix = target ? ` (${target})` : ''
  switch (code) {
    case 'invalid_registration':
      return `[internal] Invalid vector store provider registration${suffix}.`
    case 'duplicate_id':
      return `[internal] Vector store provider id is registered more than once${suffix}.`
    case 'reserved_id':
      return `[internal] The open-mercato/ vector store provider namespace is reserved for first-party packages${suffix}.`
    case 'incompatible_contract':
      return `[internal] Vector store provider does not satisfy contract version ${VECTOR_STORE_PROVIDER_CONTRACT_VERSION}${suffix}.`
    case 'descriptor_mismatch':
      return `[internal] Vector store provider runtime descriptor does not match its package metadata${suffix}.`
    case 'invalid_configuration':
      return `[internal] Invalid ${VECTOR_STORE_PROVIDER_ENV} configuration${suffix}.`
    case 'invalid_settings':
      return `[internal] Invalid settings for vector store provider${suffix}.`
    case 'not_registered':
      return `[internal] Selected vector store provider is not registered in src/providers/vector.ts${suffix}.`
    case 'unqualified_provider':
      return `[internal] Selected vector store provider is not qualified for runtime routing${suffix}.`
    case 'enterprise_required':
      return `[internal] Selected vector store provider requires OM_ENABLE_ENTERPRISE_MODULES=true${suffix}.`
    case 'load_failed':
      return `[internal] Failed to load vector store provider${suffix}.`
    case 'unavailable':
      return `[internal] Vector store provider is unavailable${suffix}.`
    case 'unsupported_operation':
      return `[internal] Vector store provider does not support the required ${context?.capability ?? 'requested'} capability${suffix}.`
    case 'timeout':
      return `[internal] Vector store provider operation timed out${suffix}.`
  }
}

/**
 * Sanitized host-authored error. Never echoes setting values, credentials,
 * tenant identifiers, or raw vendor transport error text.
 */
export class VectorStoreProviderError extends Error {
  readonly code: VectorStoreProviderErrorCode
  readonly providerId?: string
  readonly packageName?: string
  readonly capability?: VectorStoreCapabilityName
  readonly statusCode: number
  readonly issues: ReadonlyArray<VectorStoreProviderSettingsIssue>

  constructor(
    code: VectorStoreProviderErrorCode,
    message?: string,
    context?: {
      providerId?: string
      packageName?: string
      capability?: VectorStoreCapabilityName
      statusCode?: number
      issues?: ReadonlyArray<VectorStoreProviderSettingsIssue>
      cause?: unknown
    },
  ) {
    super(message ?? defaultVectorStoreErrorMessage(code, context))
    this.name = 'VectorStoreProviderError'
    this.code = code
    this.providerId = context?.providerId
    this.packageName = context?.packageName
    this.capability = context?.capability
    this.statusCode = context?.statusCode ?? (code === 'unsupported_operation' ? 409 : code === 'unavailable' || code === 'timeout' ? 503 : 500)
    this.issues = context?.issues ?? []
    if (context?.cause !== undefined) {
      Object.defineProperty(this, 'cause', { value: context.cause, enumerable: false, configurable: true })
    }
  }
}

export function isVectorStoreProviderError(error: unknown): error is VectorStoreProviderError {
  return error instanceof VectorStoreProviderError
    || (typeof error === 'object'
      && error !== null
      && (error as { name?: unknown }).name === 'VectorStoreProviderError'
      && typeof (error as { code?: unknown }).code === 'string')
}

export type VectorStoreSettingsParseResult<TSettings> =
  | { success: true; data: TSettings }
  | { success: false; error: { issues: ReadonlyArray<VectorStoreProviderSettingsIssue> } }

export interface VectorStoreProviderSettingsSchema<TSettings> {
  safeParse(input: unknown): VectorStoreSettingsParseResult<TSettings>
}

export interface VectorStoreProviderPackageMetadata {
  readonly name: string
  readonly version: string
  readonly openMercato: {
    readonly vectorStoreProvider: {
      readonly contractVersion: typeof VECTOR_STORE_PROVIDER_CONTRACT_VERSION
      readonly id: VectorStoreProviderId
      readonly edition: VectorStoreProviderEdition
      readonly driverId?: VectorDriverId
      readonly label?: string
    }
  }
}

export interface VectorStoreProviderHostContext {
  readonly generation: number
  readonly env: Record<string, string | undefined>
  readonly signal?: AbortSignal
  readonly logger: {
    debug(message: string, meta?: Record<string, unknown>): void
    warn(message: string, meta?: Record<string, unknown>): void
    error(message: string, meta?: Record<string, unknown>): void
  }
  reportError(
    error: unknown,
    meta?: {
      module?: string
      code?: string
      attributes?: Record<string, string | number | boolean | undefined>
    },
  ): void
  readonly createPgVectorHostDriver?: (
    settings: Record<string, unknown>,
  ) => Promise<VectorDriver> | VectorDriver
}

export interface VectorStoreProviderInstance {
  readonly contractVersion: typeof VECTOR_STORE_PROVIDER_CONTRACT_VERSION
  readonly id: VectorStoreProviderId
  readonly driverId: VectorDriverId
  readonly label: string
  readonly edition: VectorStoreProviderEdition
  readonly packageVersion: string
  readonly capabilities: Readonly<VectorStoreCapabilities>
  readonly driver: VectorDriver
  getHealth(options?: { fresh?: boolean; timeoutMs?: number }): Promise<VectorStoreHealthSnapshot>
  describeConfigFields?(env?: Record<string, string | undefined>): ReadonlyArray<VectorStoreConfigFieldDescriptor>
  close(): Promise<void>
}

export interface VectorStoreProviderDefinition<TSettings = Record<string, unknown>> {
  readonly contractVersion: typeof VECTOR_STORE_PROVIDER_CONTRACT_VERSION
  readonly id: VectorStoreProviderId
  readonly driverId: VectorDriverId
  readonly label: string
  readonly edition: VectorStoreProviderEdition
  readonly packageVersion: string
  readonly qualified: boolean
  readonly capabilities: Readonly<VectorStoreCapabilities>
  readonly settingsSchema: VectorStoreProviderSettingsSchema<TSettings>
  describeConfigFields?(settings: unknown, env?: Record<string, string | undefined>): ReadonlyArray<VectorStoreConfigFieldDescriptor>
  create(
    settings: TSettings,
    host: VectorStoreProviderHostContext,
  ): Promise<VectorStoreProviderInstance> | VectorStoreProviderInstance
}

export interface VectorStoreProviderRegistrationInput<TSettings = unknown> {
  readonly packageMetadata: unknown
  readonly load: () => Promise<VectorStoreProviderDefinition<TSettings>>
  readonly settings?: () => unknown
  readonly describeConfigFields?: (env?: Record<string, string | undefined>) => ReadonlyArray<VectorStoreConfigFieldDescriptor>
}

export interface VectorStoreProviderRegistration<TSettings = unknown> {
  readonly id: VectorStoreProviderId
  readonly driverId: VectorDriverId
  readonly label: string
  readonly edition: VectorStoreProviderEdition
  readonly contractVersion: typeof VECTOR_STORE_PROVIDER_CONTRACT_VERSION
  readonly packageName: string
  readonly packageVersion: string
  readonly packageMetadata: VectorStoreProviderPackageMetadata
  readonly load: () => Promise<VectorStoreProviderDefinition<TSettings>>
  readonly settings: () => unknown
  readonly describeConfigFields?: (env?: Record<string, string | undefined>) => ReadonlyArray<VectorStoreConfigFieldDescriptor>
}

export interface VectorStoreProviderManifest {
  readonly vectorProviders?: unknown
}

export type VectorStoreProviderManifestLoader = () => Promise<VectorStoreProviderManifest>

export type VectorStoreSelection = {
  readonly mode: VectorStoreSelectionMode
  readonly selector: string
  readonly providerId: VectorStoreProviderId | null
}

export interface ResolvedVectorStoreBinding {
  readonly providerId: VectorStoreProviderId
  readonly driverId: VectorDriverId
  readonly label: string
  readonly packageName: string
  readonly qualified: boolean
  readonly capabilities: Readonly<VectorStoreCapabilities>
  readonly driver: VectorDriver
  getHealth(options?: { fresh?: boolean; timeoutMs?: number }): Promise<VectorStoreHealthSnapshot>
  describeConfigFields(env?: Record<string, string | undefined>): ReadonlyArray<VectorStoreConfigFieldDescriptor>
  close(): Promise<void>
}

export interface VectorStoreResolver {
  readonly generation: number
  readonly selectionMode: VectorStoreSelectionMode
  getDefaultBinding(): ResolvedVectorStoreBinding
  resolveByDriverId(driverId: VectorDriverId): ResolvedVectorStoreBinding | null
  getCompatDrivers(): VectorDriver[]
  getActiveStoreDescriptor(options?: { fresh?: boolean; timeoutMs?: number }): Promise<VectorStoreActiveDescriptor>
  listRegisteredStores(options?: { fresh?: boolean; timeoutMs?: number }): Promise<VectorStoreRegisteredDescriptor[]>
  hasCapability(capability: VectorStoreCapabilityName, binding?: ResolvedVectorStoreBinding): boolean
  assertCapability(capability: VectorStoreCapabilityName, binding?: ResolvedVectorStoreBinding): void
  close(): Promise<void>
}
