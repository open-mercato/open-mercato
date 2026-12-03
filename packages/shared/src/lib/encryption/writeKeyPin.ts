import { tryResolve, type SoftResolver } from '../di/tryResolve'
import { isTenantDataEncryptionEnabled } from './toggles'
import { assertEncryptionServiceMethod, type TenantDataEncryptionService } from './tenantDataEncryptionService'

/**
 * Runs `fn` inside a write-key pin for `keyId` taken through the container's
 * `tenantEncryptionService` (see `TenantDataEncryptionService.runWithPinnedWriteDek`). Runs `fn`
 * unpinned when encryption is off, no key id is given or no encryption service is registered.
 */
export async function runWithContainerWritePin<T>(
  container: SoftResolver,
  keyId: string | null | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  if (!keyId || !isTenantDataEncryptionEnabled()) return fn()
  const service = tryResolve<TenantDataEncryptionService>(container, 'tenantEncryptionService')
  if (!service) return fn()
  assertEncryptionServiceMethod(service, 'runWithPinnedWriteDek')
  return service.runWithPinnedWriteDek(keyId, fn)
}
