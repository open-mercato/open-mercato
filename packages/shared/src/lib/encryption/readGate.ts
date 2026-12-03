import { isTenantDataEncryptionEnabled } from './toggles'

export type ReadGateService = {
  isEnabled?: () => boolean
  getReadDeks?: unknown
}

/**
 * Whether a read path should try to decrypt with `service`. Reads follow the key cache, not the
 * KMS health flag: a service that resolves read keys (`getReadDeks`) answers from its caches while
 * the KMS is unhealthy, so only the tenant-encryption toggle gates it. A service without
 * `getReadDeks` (an older replacement or a test double) keeps its `isEnabled()` answer.
 */
export function isEncryptedReadEnabled<T extends ReadGateService>(service: T | null | undefined): service is T {
  if (!service || !isTenantDataEncryptionEnabled()) return false
  if (typeof service.getReadDeks === 'function') return true
  return service.isEnabled?.() !== false
}
