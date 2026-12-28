import type { EntityManager } from '@mikro-orm/postgresql'
import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import type { RecoveryEvidence, RecoveryScope } from '@open-mercato/shared/lib/commands/safe-recovery-ledger'
import { AuditCommandOperationLedger } from '../commandOperationLedger'

const scope: RecoveryScope = { tenantId: '11111111-1111-4111-8111-111111111111', organizationId: null }
const evidence: RecoveryEvidence = {
  binding: {
    ...scope, realm: 'encryption-control', commandId: 'test.recovery', mode: 'execute', sourceLogId: null,
    principal: { kind: 'service', subjectId: 'fixture', credentialId: null, actorId: null, onBehalfOfId: null, delegationSource: null },
    contractId: 'fixture', contractVersion: '1', normalizerVersion: '1', intentManifestVersion: '1', resultCodec: '1',
  },
  intent: { secret: 'must-seal' }, stages: [], attemptHistory: [],
}
const transaction = {} as EntityManager

type EncryptionWriters = {
  seal(transaction: EntityManager, scope: RecoveryScope, evidence: RecoveryEvidence): Promise<unknown>
  sealQuiescenceProof(transaction: EntityManager, scope: RecoveryScope, proofId: string): Promise<string>
}

function writerFixture() {
  const service = {
    isEnabled: jest.fn(() => true),
    requireWriteDek: jest.fn(async () => ({ tenantId: scope.tenantId, key: 'fixture-write-key', fetchedAt: 0 })),
    encryptEntityPayload: jest.fn(async (_entityId: string, _payload: Record<string, unknown>, _tenantId: string, _organizationId: string | null, _options: { em: EntityManager }): Promise<Record<string, unknown>> => ({ evidenceJson: { sealed: 'ciphertext' }, quiescenceProofId: 'sealed-proof' })),
  }
  const ledger = new AuditCommandOperationLedger(transaction, service as unknown as TenantDataEncryptionService) as unknown as EncryptionWriters
  return { service, ledger }
}

it.each(['evidence', 'quiescence'] as const)('fails closed at the actual %s writer when encryption is disabled', async (kind) => {
  const { service, ledger } = writerFixture()
  service.isEnabled.mockReturnValue(false)
  const result = kind === 'evidence' ? ledger.seal(transaction, scope, evidence) : ledger.sealQuiescenceProof(transaction, scope, 'proof')
  await expect(result).rejects.toMatchObject({ reason: 'key_unavailable', mutationStarted: false })
  expect(service.requireWriteDek).not.toHaveBeenCalled()
  expect(service.encryptEntityPayload).not.toHaveBeenCalled()
})

it.each(['evidence', 'quiescence'] as const)('propagates unavailable write keys before the actual %s writer encrypts', async (kind) => {
  const { service, ledger } = writerFixture()
  const unavailable = new Error('[internal] fixture write key unavailable')
  service.requireWriteDek.mockRejectedValue(unavailable)
  const result = kind === 'evidence' ? ledger.seal(transaction, scope, evidence) : ledger.sealQuiescenceProof(transaction, scope, 'proof')
  await expect(result).rejects.toBe(unavailable)
  expect(service.requireWriteDek).toHaveBeenCalledWith(scope.tenantId, { secret: true })
  expect(service.encryptEntityPayload).not.toHaveBeenCalled()
})

it.each(['unchanged', 'missing'] as const)('refuses %s ciphertext from both actual writers', async (resultKind) => {
  const { service, ledger } = writerFixture()
  service.encryptEntityPayload.mockImplementation(async (_entityId, payload) => resultKind === 'unchanged' ? payload : {})
  await expect(ledger.seal(transaction, scope, evidence)).rejects.toMatchObject({ reason: 'key_unavailable', mutationStarted: false })
  await expect(ledger.sealQuiescenceProof(transaction, scope, 'proof')).rejects.toMatchObject({ reason: 'key_unavailable', mutationStarted: false })
})

it('seals both evidence and quiescence under the required tenant key and transaction', async () => {
  const { service, ledger } = writerFixture()
  await expect(ledger.seal(transaction, scope, evidence)).resolves.toEqual({ sealed: 'ciphertext' })
  await expect(ledger.sealQuiescenceProof(transaction, scope, 'proof')).resolves.toBe('sealed-proof')
  expect(service.requireWriteDek).toHaveBeenNthCalledWith(1, scope.tenantId, { secret: true })
  expect(service.requireWriteDek).toHaveBeenNthCalledWith(2, scope.tenantId, { secret: true })
  expect(service.encryptEntityPayload).toHaveBeenNthCalledWith(1, 'audit_logs:command_recovery_operation', { evidenceJson: evidence }, scope.tenantId, null, { em: transaction })
  expect(service.encryptEntityPayload).toHaveBeenNthCalledWith(2, 'audit_logs:command_recovery_operation', { quiescenceProofId: 'proof' }, scope.tenantId, null, { em: transaction })
})
