import {
  VaultKmsClient,
  VaultKmsError,
  type VaultKmsClientOptions,
  type VaultKmsErrorCode,
  type VaultKmsLogger,
  type VaultPreflightResult,
} from '@open-mercato/kms-driver-vault/client'
import type { KmsService } from './kms'

export {
  createDerivedKeyReader,
  resolveDerivedKeySecret,
  type DerivedSecret,
} from './kms'
export {
  isDekKey,
  resolveKmsDriverSettings,
} from './kms-driver'

export const KMS_READINESS_SOURCE_DI_PREFIX = 'kmsReadinessSource:'

export function kmsReadinessSourceKey(moduleId: string): string {
  return `${KMS_READINESS_SOURCE_DI_PREFIX}${moduleId}`
}

export type KmsReadinessClass = 'vault' | 'fallback_only' | 'neither' | 'reindex_needed'

export type StrictVaultKeyReadResult =
  | { status: 'ok'; key: string }
  | { status: 'absent' }
  | { status: 'key_deleted' }

export type StrictVaultKeyErrorCode = Exclude<VaultKmsErrorCode, 'key_deleted'>

export class StrictVaultKeyError extends Error {
  readonly code: StrictVaultKeyErrorCode

  constructor(code: StrictVaultKeyErrorCode, message: string, cause?: unknown) {
    super(message)
    this.name = 'StrictVaultKeyError'
    this.code = code
    if (cause !== undefined) {
      Object.defineProperty(this, 'cause', { value: cause, enumerable: false, configurable: true })
    }
  }
}

export function isStrictVaultKeyError(error: unknown): error is StrictVaultKeyError {
  return error instanceof StrictVaultKeyError
    || (typeof error === 'object' && error !== null && (error as { name?: unknown }).name === 'StrictVaultKeyError')
}

export type StrictVaultKeyReaderSettings = {
  vaultAddr: string
  vaultToken?: string
  vaultTokenFile?: string
  mountPath?: string
  requestTimeoutMs?: number
  recoveryCooldownMs?: number
  dekCacheTtlMs?: number
}

export interface StrictVaultKeyReader {
  preflight(signal?: AbortSignal): Promise<VaultPreflightResult>
  readKey(tenantId: string): Promise<StrictVaultKeyReadResult>
  close(): void
}

type StrictVaultClientLike = Pick<VaultKmsClient, 'preflight' | 'resolveTenantWriteDek' | 'close'>

export type CreateStrictVaultKeyReaderOptions = {
  logger?: VaultKmsLogger
  createClient?: (clientOptions: VaultKmsClientOptions) => StrictVaultClientLike
}

function isVaultKmsError(error: unknown): error is VaultKmsError {
  return error instanceof VaultKmsError
    || (typeof error === 'object' && error !== null && (error as { name?: unknown }).name === 'VaultKmsError')
}

/**
 * Strictly reads per-tenant keys from Vault KV v2 without ever creating a key or falling back to a
 * derived key. Outcomes (`ok`, `absent`, `key_deleted`) are cached for the lifetime of the reader
 * so a single readiness scan queries each tenant at most once and bypasses `recoveryCooldownMs`.
 */
export function createStrictVaultKeyReader(
  settings: StrictVaultKeyReaderSettings,
  options: CreateStrictVaultKeyReaderOptions = {},
): StrictVaultKeyReader {
  const clientOptions: VaultKmsClientOptions = {
    vaultAddr: settings.vaultAddr,
    vaultToken: settings.vaultToken,
    vaultTokenFile: settings.vaultTokenFile,
    mountPath: settings.mountPath,
    requestTimeoutMs: settings.requestTimeoutMs,
    recoveryCooldownMs: settings.recoveryCooldownMs,
    dekCacheTtlMs: settings.dekCacheTtlMs,
    strict: true,
    redactSensitiveLogs: true,
    logger: options.logger,
  }
  const client = options.createClient ? options.createClient(clientOptions) : new VaultKmsClient(clientOptions)
  const cache = new Map<string, StrictVaultKeyReadResult>()

  return {
    preflight(signal?: AbortSignal): Promise<VaultPreflightResult> {
      return client.preflight(signal)
    },
    async readKey(tenantId: string): Promise<StrictVaultKeyReadResult> {
      const cached = cache.get(tenantId)
      if (cached) return cached
      try {
        const dek = await client.resolveTenantWriteDek(tenantId, { createIfMissing: false })
        const result: StrictVaultKeyReadResult = dek
          ? { status: 'ok', key: dek.key }
          : { status: 'absent' }
        cache.set(tenantId, result)
        return result
      } catch (error) {
        if (isVaultKmsError(error)) {
          if (error.code === 'key_deleted') {
            const deleted: StrictVaultKeyReadResult = { status: 'key_deleted' }
            cache.set(tenantId, deleted)
            return deleted
          }
          throw new StrictVaultKeyError(error.code, error.message, error)
        }
        throw new StrictVaultKeyError('unavailable', 'Vault could not be reached for the key read.', error)
      }
    },
    close(): void {
      cache.clear()
      client.close()
    },
  }
}

export type KmsReadinessQueryExecutor = (
  sql: string,
  params?: readonly unknown[],
) => Promise<ReadonlyArray<Record<string, unknown>>>

export type KmsReadinessScanEvent =
  | { kind: 'value'; keyId: string | null; store: string; class: KmsReadinessClass; detail?: string }
  | { kind: 'incomplete'; store: string; reason: string }
  | { kind: 'dead_data'; store: string; count: number; reason: string }

export type KmsReadinessSourceContext = {
  query: KmsReadinessQueryExecutor
  vaultReader: StrictVaultKeyReader
  derivedReader: KmsService | null
  classifyValue: (keyId: string | null, value: unknown, opts?: { derivedCopy?: boolean }) => Promise<KmsReadinessClass | null>
  tenantId: string | null
  batchSize: number
}

export interface KmsReadinessSource {
  id: string
  ownsTables: readonly string[]
  derivedCopyTables?: readonly string[]
  scan(ctx: KmsReadinessSourceContext): AsyncIterable<KmsReadinessScanEvent>
}
