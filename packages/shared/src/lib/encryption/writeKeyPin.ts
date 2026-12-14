import { tryResolve, type SoftResolver } from '../di/tryResolve'
import { isTenantDataEncryptionEnabled } from './toggles'
import { runWithServiceWritePin, type WriteKeyService } from './serviceKeys'

/**
 * Runs `fn` inside a write-key pin for `keyId` taken through the container's
 * `tenantEncryptionService` (see `TenantDataEncryptionService.runWithPinnedWriteDek`). Runs `fn`
 * unpinned when encryption is off, no key id is given or no encryption service is registered. A
 * replacement service without `runWithPinnedWriteDek` is checked once and runs unpinned (D42).
 */
export async function runWithContainerWritePin<T>(
  container: SoftResolver,
  keyId: string | null | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  if (!keyId || !isTenantDataEncryptionEnabled()) return fn()
  const service = tryResolve<WriteKeyService>(container, 'tenantEncryptionService')
  if (!service) return fn()
  return runWithServiceWritePin(service, keyId, fn)
}
