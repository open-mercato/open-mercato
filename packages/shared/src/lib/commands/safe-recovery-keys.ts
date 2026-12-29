import { timingSafeEqual } from 'node:crypto'
import type { KmsService } from '../encryption/kms'
import { SafeCommandPreconditionError } from './safe-recovery-contract'
import { recoveryScopeSchema, type CommandRecoveryPurposeKeys, type RecoveryScope } from './safe-recovery-ledger'

export function createCommandRecoveryPurposeKeys(kms: KmsService): CommandRecoveryPurposeKeys {
  const capability = () => {
    const service = kms.commandRecoveryPurposeKeys
    if (!service || !kms.isHealthy()) throw new SafeCommandPreconditionError('key_unavailable')
    return service
  }
  const compute = async (scope: RecoveryScope, keyId: string, domain: string, canonicalBytes: string) => {
    const service = capability()
    if (!keyId || domain !== 'command-recovery-intent/v1') throw new SafeCommandPreconditionError('unsupported_contract')
    let digest: string
    try { digest = await service.compute(recoveryScopeSchema.parse(scope), keyId, domain, canonicalBytes) } catch {
      throw new SafeCommandPreconditionError('key_unavailable')
    }
    if (!/^[a-f0-9]{64}$/.test(digest)) throw new SafeCommandPreconditionError('key_unavailable')
    return digest
  }
  return {
    async currentForIssuance(scope) {
      let current: Awaited<ReturnType<CommandRecoveryPurposeKeys['currentForIssuance']>>
      try { current = await capability().currentForIssuance(recoveryScopeSchema.parse(scope)) } catch {
        throw new SafeCommandPreconditionError('key_unavailable')
      }
      if (!current.keyId || current.algorithm !== 'HMAC-SHA256' || current.canonicalizerVersion !== '1') throw new SafeCommandPreconditionError('key_unavailable')
      return current
    },
    compute,
    async compare(scope, keyId, domain, canonicalBytes, expected) {
      const actual = await compute(scope, keyId, domain, canonicalBytes)
      return /^[a-f0-9]{64}$/.test(expected) && timingSafeEqual(Buffer.from(actual, 'hex'), Buffer.from(expected, 'hex'))
    },
    async canRetainReferences(scope, keyIds) {
      try { return await capability().canRetainReferences(recoveryScopeSchema.parse(scope), keyIds) } catch {
        throw new SafeCommandPreconditionError('key_unavailable')
      }
    },
  }
}
