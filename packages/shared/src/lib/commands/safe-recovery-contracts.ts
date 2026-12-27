import { SafeCommandPreconditionError } from './safe-recovery-contract'
import { recoveryVersionsSchema, type RecoveryVersions } from './safe-recovery-ledger'
import type { SafeRecoveryContract, SafeRecoveryContracts, SafeRecoveryInvocation } from './safe-recovery'

export function createSafeRecoveryContracts(entries: readonly { contract: SafeRecoveryContract; current: boolean }[]): SafeRecoveryContracts {
  const versions = new Map<string, SafeRecoveryContract>()
  const current = new Map<string, SafeRecoveryContract>()
  const versionKey = (value: RecoveryVersions) => JSON.stringify([value.contractId, value.contractVersion, value.normalizerVersion, value.intentManifestVersion, value.resultCodec])
  const invocationKey = (value: Pick<SafeRecoveryInvocation, 'realm' | 'commandId' | 'mode'>) => JSON.stringify([value.realm, value.commandId, value.mode])
  for (const entry of entries) {
    const contract = entry.contract
    const metadata = recoveryVersionsSchema.parse({ contractId: contract.id, contractVersion: contract.version, normalizerVersion: contract.normalizerVersion, intentManifestVersion: contract.intentManifestVersion, resultCodec: contract.resultCodec })
    const key = versionKey(metadata)
    if (versions.has(key)) throw new Error('[internal] Duplicate recovery contract version')
    versions.set(key, Object.freeze(contract))
    if (entry.current) {
      const lane = invocationKey(contract)
      if (current.has(lane)) throw new Error('[internal] Ambiguous current recovery contract')
      current.set(lane, versions.get(key)!)
    }
  }
  return {
    current(invocation) {
      const contract = current.get(invocationKey(invocation))
      if (!contract) throw new SafeCommandPreconditionError('unsupported_contract')
      return contract
    },
    historical(metadata) {
      const contract = versions.get(versionKey(recoveryVersionsSchema.parse(metadata)))
      if (!contract) throw new SafeCommandPreconditionError('protocol_unready')
      return contract
    },
  }
}
