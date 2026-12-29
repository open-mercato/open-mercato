import { randomUUID } from 'node:crypto'
import { LockMode, raw } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { requireServiceWriteDek } from '@open-mercato/shared/lib/encryption/serviceKeys'
import { getTransactionLifetime } from '@open-mercato/shared/lib/commands/transaction-lifetime'
import { beforeRecoveryAuthority } from '@open-mercato/shared/lib/commands/safe-recovery-readiness'
import { canonicalizeSafeIntent, SafeCommandPreconditionError, safeIdentityV1Schema, type SafeIdentityV1 } from '@open-mercato/shared/lib/commands/safe-recovery-contract'
import {
  recoveryBindingSchema, recoveryEvidenceSchema, recoveryScopeSchema, recoveryVersionsSchema,
  type CommandOperationLedger, type RecoveryAcquire, type RecoveryBinding, type RecoveryEvidence,
  type RecoveryOperation, type RecoveryOperationState, type RecoveryScope, type RecoveryOperationMetadata,
} from '@open-mercato/shared/lib/commands/safe-recovery-ledger'
import { CommandRecoveryNamespace, CommandRecoveryOperation } from '../data/entities'

const transitions: Record<RecoveryOperationState, readonly RecoveryOperationState[]> = {
  issued_unattempted: [],
  reserved: ['executing', 'outcome_unknown', 'rolled_back_proven'],
  executing: ['executing', 'domain_committed', 'outcome_unknown', 'rolled_back_proven'],
  outcome_unknown: [],
  domain_committed: ['effects_pending', 'completed', 'outcome_unknown'],
  effects_pending: ['effects_pending', 'completed', 'outcome_unknown'],
  completed: [],
  rolled_back_proven: [],
}

export class AuditCommandOperationLedger implements CommandOperationLedger {
  readonly protocol = 'command-recovery/v1' as const

  constructor(
    private readonly em: EntityManager,
    private readonly tenantEncryptionService: TenantDataEncryptionService,
  ) {}

  async assertLegacyWriteAllowed(rawScope: RecoveryScope | null, commandId: string, mode: RecoveryBinding['mode']): Promise<void> {
    const parsedScope = rawScope === null ? null : recoveryScopeSchema.safeParse(rawScope)
    if (parsedScope?.success === false) throw new SafeCommandPreconditionError('unsupported_scope')
    const scope = parsedScope?.data ?? null
    const metadata = this.em.getMetadata(CommandRecoveryNamespace)
    const registrySchema = metadata.schema ?? this.em.config.get('schema') ?? 'public'
    const effectiveSchema = metadata.schema ?? this.em.schema ?? this.em.config.get('schema') ?? 'public'
    const tableName = metadata.tableName
    if (!registrySchema || registrySchema === '*' || effectiveSchema !== registrySchema || !tableName) throw new SafeCommandPreconditionError('schema_unready')
    const qualifiedTable = [registrySchema, tableName].map((identifier) => this.em.getPlatform().quoteIdentifier(identifier)).join('.')
    await this.em.fork({ clear: true, useContext: false, keepTransactionContext: false }).transactional(async (transaction) => {
      if (!transaction.isInTransaction()) throw new SafeCommandPreconditionError('ledger_unavailable')
      await transaction.execute('set local row_security = off')
      if (scope === null) {
        const rows = await transaction.execute<{ registered: boolean }[]>(`select exists (select 1 from ${qualifiedTable} where protected_writers @> ?::jsonb) as registered`, [JSON.stringify([{ commandId, mode }])])
        if (typeof rows[0]?.registered !== 'boolean') throw new SafeCommandPreconditionError('ledger_unavailable')
        if (rows[0].registered) throw new SafeCommandPreconditionError('unsupported_scope')
        return
      }
      const namespaces = await findWithDecryption(transaction, CommandRecoveryNamespace, scope, { schema: registrySchema, refresh: true, cache: false }, { ...scope, encryptionService: this.tenantEncryptionService })
      if (namespaces.some((namespace) => namespace.protectedWriters.some((writer) => writer.commandId === commandId && writer.mode === mode))) throw new SafeCommandPreconditionError('migration_required')
    }, { readOnly: false })
  }

  async issue(rawBinding: RecoveryBinding, keyId: string, fingerprint: (identity: SafeIdentityV1, generation: number) => Promise<string>, rawEvidence: RecoveryEvidence): Promise<RecoveryOperation> {
    const binding = recoveryBindingSchema.parse(rawBinding)
    const scope = recoveryScopeSchema.parse({ tenantId: binding.tenantId, organizationId: binding.organizationId })
    const evidence = recoveryEvidenceSchema.parse(rawEvidence)
    if (JSON.stringify(binding) !== JSON.stringify(evidence.binding)) throw new SafeCommandPreconditionError('identity_mismatch')
    if (!keyId) throw new SafeCommandPreconditionError('key_unavailable')
    return this.em.fork().transactional(async (transaction) => {
      const namespace = await this.namespace(transaction, scope, { realm: binding.realm })
      this.active(namespace)
      if (!namespace.payloadRetentionHours || namespace.payloadRetentionHours < 1 || !namespace.admissionCapacity || namespace.admissionCapacity < 1) {
        throw new SafeCommandPreconditionError('retention_unconfigured')
      }
      if (!namespace.protectedWriters.some((writer) => writer.commandId === binding.commandId && writer.mode === binding.mode)) {
        throw new SafeCommandPreconditionError('unsupported_contract')
      }
      const count = await transaction.count(CommandRecoveryOperation, { ...scope, namespaceId: namespace.id })
      if (count >= namespace.admissionCapacity) throw new SafeCommandPreconditionError('capacity_exhausted')
      const identity: SafeIdentityV1 = { protocol: this.protocol, namespaceId: namespace.id, operationId: randomUUID(), issuanceId: randomUUID() }
      const digest = await fingerprint(identity, namespace.generation)
      if (!/^[a-f0-9]{64}$/.test(digest)) throw new SafeCommandPreconditionError('key_unavailable')
      const operation = transaction.create(CommandRecoveryOperation, {
        ...scope, namespaceId: identity.namespaceId, operationId: identity.operationId, issuanceId: identity.issuanceId,
        generation: namespace.generation, revisionToken: randomUUID(), keyId, fingerprint: digest,
        payloadExpiresAt: new Date(Date.now() + namespace.payloadRetentionHours * 60 * 60 * 1000),
        versionsJson: { contractId: binding.contractId, contractVersion: binding.contractVersion, normalizerVersion: binding.normalizerVersion, intentManifestVersion: binding.intentManifestVersion, resultCodec: binding.resultCodec }, state: 'issued_unattempted', revision: 1, attempt: 0, ownerToken: null, createdAt: new Date(), updatedAt: new Date(),
        evidenceJson: await this.seal(transaction, scope, evidence),
      })
      transaction.persist(operation)
      await transaction.flush()
      return this.result(operation, evidence)
    })
  }

  async readMetadata(rawScope: RecoveryScope, rawIdentity: SafeIdentityV1): Promise<RecoveryOperationMetadata> {
    const scope = recoveryScopeSchema.parse(rawScope)
    const identity = safeIdentityV1Schema.parse(rawIdentity)
    return this.em.fork().transactional(async (transaction) => {
      const namespace = await this.namespace(transaction, scope, { id: identity.namespaceId })
      if (namespace.state === 'retired') throw new SafeCommandPreconditionError('namespace_retired')
      const row = await findOneWithDecryption(transaction, CommandRecoveryOperation, {
        ...scope, namespaceId: identity.namespaceId, operationId: identity.operationId, issuanceId: identity.issuanceId,
      }, { fields: ['id', 'namespaceId', 'operationId', 'issuanceId', 'state', 'generation', 'revisionToken', 'attempt', 'ownerToken', 'dispatchStageId', 'quiescenceProofId', 'keyId', 'fingerprint', 'versionsJson', 'payloadExpiresAt'], lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true }, { ...scope, encryptionService: this.tenantEncryptionService })
      if (!row) throw new SafeCommandPreconditionError('issuance_invalid')
      return { identity, state: row.state, generation: row.generation, revision: row.revisionToken, attempt: row.attempt, owner: row.ownerToken, dispatchStageId: row.dispatchStageId, quiescenceProofId: row.quiescenceProofId, keyId: row.keyId, fingerprint: row.fingerprint, versions: recoveryVersionsSchema.parse(row.versionsJson), resultExpired: row.state === 'completed' && row.payloadExpiresAt.getTime() <= Date.now() }
    })
  }

  async read(rawScope: RecoveryScope, rawIdentity: SafeIdentityV1): Promise<RecoveryOperation> {
    const scope = recoveryScopeSchema.parse(rawScope)
    const identity = safeIdentityV1Schema.parse(rawIdentity)
    return this.em.fork().transactional(async (transaction) => {
      const namespace = await this.namespace(transaction, scope, { id: identity.namespaceId })
      if (namespace.state === 'retired') throw new SafeCommandPreconditionError('namespace_retired')
      const operation = await this.operation(transaction, scope, identity)
      return this.result(operation)
    })
  }

  async acquire(rawScope: RecoveryScope, rawIdentity: SafeIdentityV1, expectedRevision: string): Promise<RecoveryAcquire> {
    const scope = recoveryScopeSchema.parse(rawScope)
    const identity = safeIdentityV1Schema.parse(rawIdentity)
    return this.em.fork().transactional(async (transaction) => {
      const namespace = await this.namespace(transaction, scope, { id: identity.namespaceId })
      this.active(namespace)
      const operation = await this.operation(transaction, scope, identity)
      if (operation.state !== 'issued_unattempted') return { kind: 'existing', operation: this.result(operation) }
      if (!namespace.payloadRetentionHours || namespace.payloadRetentionHours < 1 || !namespace.admissionCapacity || namespace.admissionCapacity < 1) throw new SafeCommandPreconditionError('retention_unconfigured')
      if (operation.generation !== namespace.generation || operation.revisionToken !== expectedRevision) {
        throw new SafeCommandPreconditionError('revision_conflict')
      }
      operation.state = 'reserved'
      operation.attempt = 1
      operation.ownerToken = randomUUID()
      await this.update(transaction, scope, operation, expectedRevision)
      return { kind: 'acquired', operation: this.result(operation) }
    })
  }

  async lockForDomain(rawScope: RecoveryScope, previous: RecoveryOperation, transaction: EntityManager): Promise<void> {
    const scope = recoveryScopeSchema.parse(rawScope)
    if (!transaction.isInTransaction() || !getTransactionLifetime(transaction)) throw new Error('[internal] Recovery domain lock requires owned transaction')
    const namespace = await this.namespace(transaction, scope, { id: previous.identity.namespaceId })
    this.active(namespace)
    const operation = await this.operation(transaction, scope, previous.identity)
    if (operation.state !== 'executing' || operation.generation !== namespace.generation || operation.revisionToken !== previous.revision || !previous.owner || operation.ownerToken !== previous.owner) throw new Error('[internal] Recovery domain lock lost authority')
  }

  async transition(rawScope: RecoveryScope, previous: RecoveryOperation, state: RecoveryOperationState, evidence: RecoveryEvidence, transactionalEm?: EntityManager): Promise<RecoveryOperation> {
    const scope = recoveryScopeSchema.parse(rawScope)
    const apply = async (transaction: EntityManager) => {
      const namespace = await this.namespace(transaction, scope, { id: previous.identity.namespaceId })
      this.active(namespace)
      const operation = await this.operation(transaction, scope, previous.identity)
      if (operation.generation !== namespace.generation || operation.revisionToken !== previous.revision || !previous.owner || operation.ownerToken !== previous.owner) {
        throw new Error('[internal] Stale command recovery authority')
      }
      if (!transitions[operation.state].includes(state)) throw new Error('[internal] Invalid command recovery transition')
      const parsed = recoveryEvidenceSchema.parse(evidence)
      const prior = this.result(operation).evidence
      if (canonicalizeSafeIntent(parsed.binding) !== canonicalizeSafeIntent(prior.binding) || canonicalizeSafeIntent(parsed.intent) !== canonicalizeSafeIntent(prior.intent)) throw new Error('[internal] Immutable command recovery intent changed')
      if (canonicalizeSafeIntent(parsed.attemptHistory) !== canonicalizeSafeIntent(prior.attemptHistory)) throw new Error('[internal] Immutable recovery attempt history changed')
      if (prior.effectiveInput !== undefined && canonicalizeSafeIntent(parsed.effectiveInput) !== canonicalizeSafeIntent(prior.effectiveInput)) throw new Error('[internal] Immutable prepared command input changed')
      if (operation.state === 'domain_committed' || operation.state === 'effects_pending') {
        if (canonicalizeSafeIntent(parsed.result) !== canonicalizeSafeIntent(prior.result) || parsed.stages.length !== prior.stages.length) throw new Error('[internal] Immutable command recovery result or plan changed')
        const allowedStageStates: Record<string, readonly string[]> = { not_started: ['not_started', 'dispatching', 'not_dispatched'], suppressed: ['suppressed'], dispatching: ['dispatching', 'publisher_returned', 'not_dispatched', 'unknown'], publisher_returned: ['publisher_returned'], not_dispatched: ['not_dispatched', 'dispatching'], unknown: ['unknown'] }
        parsed.stages.forEach((stage, ordinal) => {
          const original = prior.stages[ordinal]
          const immutable = (entry: typeof stage) => ({ id: entry.id, entry: entry.entry, ordinal: entry.ordinal, kind: entry.kind, moduleId: entry.moduleId, codec: entry.codec, payload: entry.payload })
          if (canonicalizeSafeIntent(immutable(stage)) !== canonicalizeSafeIntent(immutable(original)) || !allowedStageStates[original.state].includes(stage.state)) throw new Error('[internal] Immutable recovery stage or receipt changed')
          if (original.state === 'publisher_returned' && stage.proofId !== original.proofId) throw new Error('[internal] Immutable recovery publisher receipt changed')
        })
      }
      const dispatching = parsed.stages.filter((stage) => stage.state === 'dispatching')
      if (dispatching.length > 1) throw new Error('[internal] Multiple recovery stages cannot hold dispatch authority')
      if (state === 'effects_pending') operation.dispatchStageId = dispatching[0]?.id ?? null
      if (state === 'completed') operation.dispatchStageId = null
      operation.state = state
      if (['domain_committed', 'completed', 'outcome_unknown', 'rolled_back_proven'].includes(state)) operation.ownerToken = null
      const sealedEvidence = await this.seal(transaction, scope, parsed)
      await this.update(transaction, scope, operation, previous.revision, sealedEvidence)
      return this.result(operation, parsed)
    }
    if (transactionalEm) {
      if (!transactionalEm.isInTransaction() || !getTransactionLifetime(transactionalEm)) throw new Error('[internal] Recovery transition requires owned transaction lifetime')
      return apply(transactionalEm)
    }
    return this.em.fork().transactional(apply)
  }

  async releaseReconciliation(rawScope: RecoveryScope, previous: RecoveryOperation): Promise<RecoveryOperation> {
    const scope = recoveryScopeSchema.parse(rawScope)
    return this.em.fork().transactional(async (transaction) => {
      const namespace = await this.namespace(transaction, scope, { id: previous.identity.namespaceId })
      this.active(namespace)
      const operation = await this.operation(transaction, scope, previous.identity)
      const evidence = this.result(operation).evidence
      if (!previous.owner || operation.ownerToken !== previous.owner || operation.revisionToken !== previous.revision || operation.generation !== namespace.generation || !['domain_committed', 'effects_pending'].includes(operation.state) || evidence.stages.some((stage) => stage.state === 'dispatching' || stage.state === 'unknown')) throw new Error('[internal] Recovery reconciliation cannot release live dispatch authority')
      operation.ownerToken = null
      await this.update(transaction, scope, operation, previous.revision)
      return this.result(operation)
    })
  }

  async claimReconciliation(scope: RecoveryScope, previous: RecoveryOperation): Promise<RecoveryAcquire> {
    return this.claim(scope, previous, false)
  }

  async retryProvenRollback(scope: RecoveryScope, previous: RecoveryOperation, proofId: string, expectedRevision: string): Promise<RecoveryAcquire> {
    if (previous.revision !== expectedRevision || previous.evidence.rollbackProofId !== proofId) throw new SafeCommandPreconditionError('proof_invalid')
    return this.claim(scope, previous, true)
  }

  private async claim(rawScope: RecoveryScope, previous: RecoveryOperation, retry: boolean): Promise<RecoveryAcquire> {
    const scope = recoveryScopeSchema.parse(rawScope)
    return this.em.fork().transactional(async (transaction) => {
      const namespace = await this.namespace(transaction, scope, { id: previous.identity.namespaceId })
      this.active(namespace)
      const operation = await this.operation(transaction, scope, previous.identity)
      const stateAllowed = retry ? operation.state === 'rolled_back_proven' : ['domain_committed', 'effects_pending'].includes(operation.state)
      if (!stateAllowed || operation.ownerToken || operation.revisionToken !== previous.revision || operation.generation !== namespace.generation) {
        return { kind: 'existing', operation: this.result(operation) }
      }
      if (retry && this.result(operation).evidence.rollbackProofId !== previous.evidence.rollbackProofId) throw new SafeCommandPreconditionError('proof_invalid')
      const prior = this.result(operation).evidence
      let evidence = prior
      let sealedEvidence: Record<string, unknown> | null | undefined
      if (retry) {
        if (!namespace.payloadRetentionHours || namespace.payloadRetentionHours < 1 || !namespace.admissionCapacity || namespace.admissionCapacity < 1) throw new SafeCommandPreconditionError('retention_unconfigured')
        const { rollbackProofId, ...remaining } = prior
        if (!rollbackProofId) throw new SafeCommandPreconditionError('proof_invalid')
        evidence = recoveryEvidenceSchema.parse({ ...remaining, attemptHistory: [...prior.attemptHistory, { attempt: operation.attempt, proofId: rollbackProofId, revision: operation.revisionToken }] })
        sealedEvidence = await this.seal(transaction, scope, evidence)
        operation.attempt += 1
        operation.state = 'reserved'
      }
      operation.ownerToken = randomUUID()
      await this.update(transaction, scope, operation, previous.revision, sealedEvidence)
      return { kind: 'acquired', operation: this.result(operation, evidence) }
    })
  }

  async recordRetiringQuiescence(rawScope: RecoveryScope, previous: RecoveryOperation, proofId: string): Promise<void> {
    const scope = recoveryScopeSchema.parse(rawScope)
    const identity = safeIdentityV1Schema.parse(previous.identity)
    if (typeof proofId !== 'string' || !proofId.length || !previous.evidence.stages.some((stage) => stage.id === previous.dispatchStageId && stage.state === 'dispatching')) throw new Error('[internal] Invalid stage quiescence proof')
    await this.em.fork().transactional(async (transaction) => {
      const namespace = await this.namespace(transaction, scope, { id: identity.namespaceId })
      if (namespace.state !== 'retiring' || namespace.generation !== previous.generation + 1 || !previous.owner || !previous.dispatchStageId) throw new Error('[internal] Recovery quiescence receipt has no retiring dispatch authority')
      const sealedProof = await this.sealQuiescenceProof(transaction, scope, proofId)
      const changed = await transaction.nativeUpdate(CommandRecoveryOperation, {
        ...scope, namespaceId: identity.namespaceId, operationId: identity.operationId, issuanceId: identity.issuanceId,
        state: 'effects_pending', generation: previous.generation, ownerToken: previous.owner,
        dispatchStageId: previous.dispatchStageId, revisionToken: previous.revision, quiescenceProofId: null,
      }, { state: 'outcome_unknown', ownerToken: null, quiescenceProofId: sealedProof, revision: raw('revision + 1'), revisionToken: randomUUID(), updatedAt: new Date() })
      if (changed !== 1) throw new Error('[internal] Recovery quiescence receipt lost its existing owner revision')
    })
  }

  async beginRetirement(rawScope: RecoveryScope, namespaceId: string): Promise<void> {
    const scope = recoveryScopeSchema.parse(rawScope)
    await this.em.fork().transactional(async (transaction) => {
      const namespace = await this.namespace(transaction, scope, { id: namespaceId })
      if (namespace.state === 'retired' || namespace.state === 'retiring') return
      namespace.state = 'retiring'
      namespace.generation += 1
      await transaction.flush()
    })
  }

  async finishRetirement(rawScope: RecoveryScope, namespaceId: string): Promise<boolean> {
    const scope = recoveryScopeSchema.parse(rawScope)
    const metadata = this.em.getMetadata(CommandRecoveryOperation)
    const schema = metadata.schema ?? this.em.config.get('schema') ?? 'public'
    const effectiveSchema = metadata.schema ?? this.em.schema ?? this.em.config.get('schema') ?? 'public'
    if (!schema || schema === '*' || effectiveSchema !== schema) throw new SafeCommandPreconditionError('schema_unready')
    return beforeRecoveryAuthority(() => this.em.fork({ clear: true, useContext: false, keepTransactionContext: false }).transactional(async (transaction) => {
      if (!transaction.isInTransaction()) throw new SafeCommandPreconditionError('ledger_unavailable')
      await transaction.execute('set local row_security = off')
      const namespace = await this.namespace(transaction, scope, { id: namespaceId })
      if (namespace.state === 'retired') return true
      if (namespace.state !== 'retiring') return false
      const operations = await findWithDecryption(transaction, CommandRecoveryOperation, { ...scope, namespaceId }, { schema, refresh: true, cache: false }, { ...scope, encryptionService: this.tenantEncryptionService })
      const unresolved = operations.some((operation) => {
        if (operation.ownerToken || !operation.evidenceJson) return true
        const evidence = recoveryEvidenceSchema.parse(operation.evidenceJson)
        const lateStage = operation.state === 'outcome_unknown' && operation.dispatchStageId && operation.quiescenceProofId
          ? evidence.stages.find((stage) => stage.id === operation.dispatchStageId && stage.state === 'dispatching')
          : undefined
        if (operation.dispatchStageId && !lateStage) return true
        if (!['issued_unattempted', 'completed', 'rolled_back_proven', 'domain_committed', 'effects_pending'].includes(operation.state) && !lateStage) return true
        return evidence.stages.some((stage) => {
          if (['suppressed', 'not_started', 'not_dispatched'].includes(stage.state)) return false
          if (stage.state === 'publisher_returned' && stage.proofId) return false
          return stage.id !== lateStage?.id
        })
      })
      if (unresolved) return false
      await transaction.nativeUpdate(CommandRecoveryOperation, { ...scope, namespaceId }, { evidenceJson: null, quiescenceProofId: null, dispatchStageId: null, updatedAt: new Date() }, { schema })
      namespace.state = 'retired'
      await transaction.flush()
      return true
    }, { readOnly: false }))
  }

  private async namespace(transaction: EntityManager, scope: RecoveryScope, selector: { id: string } | { realm: string }): Promise<CommandRecoveryNamespace> {
    const namespace = await findOneWithDecryption(transaction, CommandRecoveryNamespace, { ...selector, ...scope, scopeKey: `${scope.tenantId}:${scope.organizationId ?? '-'}` }, { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true }, { ...scope, encryptionService: this.tenantEncryptionService })
    if (!namespace) throw new SafeCommandPreconditionError('unsupported_host')
    return namespace
  }

  private active(namespace: CommandRecoveryNamespace): void {
    if (namespace.state === 'retired') throw new SafeCommandPreconditionError('namespace_retired')
    if (namespace.state === 'retiring') throw new SafeCommandPreconditionError('namespace_retiring')
    if (namespace.state !== 'active') throw new SafeCommandPreconditionError('protocol_unready')
  }

  private async operation(transaction: EntityManager, scope: RecoveryScope, identity: SafeIdentityV1): Promise<CommandRecoveryOperation> {
    const operation = await findOneWithDecryption(transaction, CommandRecoveryOperation, {
      ...scope, namespaceId: identity.namespaceId, operationId: identity.operationId, issuanceId: identity.issuanceId,
    }, { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true }, { ...scope, encryptionService: this.tenantEncryptionService })
    if (!operation) throw new SafeCommandPreconditionError('issuance_invalid')
    return operation
  }

  private async seal(transaction: EntityManager, scope: RecoveryScope, evidence: RecoveryEvidence): Promise<Record<string, unknown> | null> {
    if (!this.tenantEncryptionService.isEnabled()) throw new SafeCommandPreconditionError('key_unavailable')
    if (!await requireServiceWriteDek(this.tenantEncryptionService, scope.tenantId, { secret: true })) throw new SafeCommandPreconditionError('key_unavailable')
    const sealed = await this.tenantEncryptionService.encryptEntityPayload('audit_logs:command_recovery_operation', { evidenceJson: evidence }, scope.tenantId, scope.organizationId, { em: transaction })
    if (JSON.stringify(sealed.evidenceJson) === JSON.stringify(evidence) || sealed.evidenceJson === undefined) throw new SafeCommandPreconditionError('key_unavailable')
    return sealed.evidenceJson as Record<string, unknown> | null
  }

  private async sealQuiescenceProof(transaction: EntityManager, scope: RecoveryScope, proofId: string): Promise<string> {
    if (!this.tenantEncryptionService.isEnabled()) throw new SafeCommandPreconditionError('key_unavailable')
    if (!await requireServiceWriteDek(this.tenantEncryptionService, scope.tenantId, { secret: true })) throw new SafeCommandPreconditionError('key_unavailable')
    const sealed = await this.tenantEncryptionService.encryptEntityPayload('audit_logs:command_recovery_operation', { quiescenceProofId: proofId }, scope.tenantId, scope.organizationId, { em: transaction })
    if (typeof sealed.quiescenceProofId !== 'string' || sealed.quiescenceProofId === proofId) throw new SafeCommandPreconditionError('key_unavailable')
    return sealed.quiescenceProofId
  }

  private async update(transaction: EntityManager, scope: RecoveryScope, operation: CommandRecoveryOperation, expectedRevision: string, sealedEvidence?: Record<string, unknown> | null): Promise<void> {
    const revisionToken = randomUUID()
    const updated = await transaction.nativeUpdate(CommandRecoveryOperation, {
      id: operation.id, ...scope, namespaceId: operation.namespaceId, revisionToken: expectedRevision,
    }, {
      state: operation.state, attempt: operation.attempt, ownerToken: operation.ownerToken, dispatchStageId: operation.dispatchStageId,
      ...(sealedEvidence !== undefined ? { evidenceJson: sealedEvidence } : {}), revision: operation.revision + 1, revisionToken, updatedAt: new Date(),
    })
    if (updated !== 1) throw new Error('[internal] Command recovery CAS lost authority')
    operation.revision += 1
    operation.revisionToken = revisionToken
  }

  private result(operation: CommandRecoveryOperation, evidence?: RecoveryEvidence): RecoveryOperation {
    return {
      identity: { protocol: this.protocol, namespaceId: operation.namespaceId, operationId: operation.operationId, issuanceId: operation.issuanceId },
      state: operation.state, generation: operation.generation, revision: operation.revisionToken,
      attempt: operation.attempt, owner: operation.ownerToken, dispatchStageId: operation.dispatchStageId, quiescenceProofId: operation.quiescenceProofId, keyId: operation.keyId,
      fingerprint: operation.fingerprint, versions: recoveryVersionsSchema.parse(operation.versionsJson), evidence: evidence ?? recoveryEvidenceSchema.parse(operation.evidenceJson),
    }
  }
}
