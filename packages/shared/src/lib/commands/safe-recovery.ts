import { beforeRecoveryAuthority, recoveryReadinessError } from './safe-recovery-readiness'
import { isCrudHttpError } from '../crud/errors'
import { createLogger } from '../logger'
import { reportTelemetryError } from '../telemetry/runtime'
import { buildSafeRecoveryIntent } from './safe-recovery-intent'
import { randomUUID } from 'node:crypto'
import { canonicalizeSafeIntent, SafeCommandPreconditionError, safeIdentityV1Schema, type SafeIdentityV1, type SafeOutcomeV1 } from './safe-recovery-contract'
import { recoveryBindingSchema, recoveryEvidenceSchema, recoveryScopeSchema, recoveryStageSchema, type CommandOperationLedger, type CommandRecoveryPurposeKeys, type RecoveryAcquire, type RecoveryBinding, type RecoveryEvidence, type RecoveryOperation, type RecoveryScope, type RecoveryStage } from './safe-recovery-ledger'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandRuntimeContext } from './types'
import type { QueuedCrudSideEffect } from '../data/engine'

export type SafeRecoveryInvocation = {
  commandId: string
  mode: RecoveryBinding['mode']
  realm: string
  input: unknown
  ctx: CommandRuntimeContext
  sourceLogId: string | null
}

export interface SafeRecoveryContract {
  readonly id: string
  readonly version: string
  readonly normalizerVersion: string
  readonly intentManifestVersion: string
  readonly resultCodec: string
  readonly commandId: string
  readonly mode: RecoveryBinding['mode']
  readonly realm: string
  isReady(): Promise<boolean> | boolean
  authorizeCurrent(invocation: SafeRecoveryInvocation): Promise<RecoveryBinding>
  normalize(invocation: SafeRecoveryInvocation): unknown
  prepareInput(invocation: SafeRecoveryInvocation): unknown
  authorizeMutation(invocation: SafeRecoveryInvocation): Promise<void>
  materialize(args: { invocation: SafeRecoveryInvocation; result: unknown; pendingEffects: readonly QueuedCrudSideEffect[] }): readonly RecoveryStage[]
  validateResult(result: unknown): unknown
  validateStage(stage: RecoveryStage): void
  publishStage(stage: RecoveryStage, ctx: CommandRuntimeContext): Promise<void | { kind: 'quiescent'; proofId: string }>
}

export interface SafeRecoveryContracts {
  current(invocation: SafeRecoveryInvocation): SafeRecoveryContract
  historical(versions: Pick<RecoveryBinding, 'contractId' | 'contractVersion' | 'normalizerVersion' | 'intentManifestVersion' | 'resultCodec'>): SafeRecoveryContract
}

export type SafeRecoveryCore = (args: {
  operation: RecoveryOperation
  prepare(effectiveInput: unknown, transactionalEm?: EntityManager): Promise<void>
  acknowledgeRollback(proofId: string): Promise<void>
  commit(result: unknown, stages: readonly RecoveryStage[], transactionalEm?: EntityManager): Promise<void>
}) => Promise<void>

type ExpiredRecovery = Extract<SafeOutcomeV1, { kind: 'result_expired' }>

const logger = createLogger('shared').child({ component: 'command-recovery' })

function reportRecoveryDiagnostic(
  stage: string,
  error: unknown,
  context: {
    commandId?: string
    namespaceId?: string
    operationId?: string
    attempt?: number
    contractId?: string
  },
): void {
  const errorName = error instanceof Error ? error.name : typeof error
  const reason = error instanceof SafeCommandPreconditionError ? error.reason : undefined
  try {
    logger.warn('Command recovery bookkeeping failure', {
      stage,
      commandId: context.commandId,
      namespaceId: context.namespaceId,
      operationId: context.operationId,
      attempt: context.attempt,
      contractId: context.contractId,
      errorName,
      ...(reason ? { reason } : {}),
    })
  } catch {
    // Diagnostic logging must never alter conservative recovery outcomes.
  }
  try {
    reportTelemetryError(error, {
      module: 'commands',
      code: `commands.recovery.${stage}`,
      attributes: {
        'command.recovery.stage': stage,
        ...(context.commandId ? { 'command.id': context.commandId } : {}),
        ...(context.contractId ? { 'command.recovery.contract_id': context.contractId } : {}),
        ...(reason ? { 'command.recovery.reason': reason } : {}),
      },
    })
  } catch {
    // Diagnostic telemetry reporting must never alter conservative recovery outcomes.
  }
}

const locallyActiveOwners = new Set<string>()
const ownerKey = (operation: RecoveryOperation) => JSON.stringify([operation.identity.namespaceId, operation.identity.operationId, operation.attempt, operation.owner])

const domain = 'command-recovery-intent/v1'

export class SafeCommandRecovery {
  constructor(
    private readonly ledger: CommandOperationLedger,
    private readonly keys: CommandRecoveryPurposeKeys,
    private readonly contracts: SafeRecoveryContracts,
  ) {}

  contract(invocation: SafeRecoveryInvocation): SafeRecoveryContract {
    return this.contracts.current(invocation)
  }

  async issue(invocation: SafeRecoveryInvocation): Promise<SafeIdentityV1> {
    this.preflight(invocation)
    const contract = this.contracts.current(invocation)
    const binding = recoveryBindingSchema.parse(await contract.authorizeCurrent(invocation))
    this.bindingMatchesInvocation(binding, invocation, contract)
    await this.assertContractReady(contract)
    const intent = buildSafeRecoveryIntent(invocation, contract.normalize(invocation))
    canonicalizeSafeIntent(intent)
    const scope = this.scope(binding)
    const key = await this.keys.currentForIssuance(scope)
    if (!await this.keys.canRetainReferences(scope, [key.keyId])) throw new SafeCommandPreconditionError('key_unavailable')
    const evidence = recoveryEvidenceSchema.parse({ binding, intent, stages: [] })
    const issued = await beforeRecoveryAuthority(() => this.ledger.issue(binding, key.keyId, (identity, generation) => this.keys.compute(scope, key.keyId, domain, this.bytes(identity, generation, binding, intent)), evidence))
    return issued.identity
  }

  async inspect(identity: SafeIdentityV1, invocation: SafeRecoveryInvocation): Promise<SafeOutcomeV1> {
    const operation = await this.lookup(identity, invocation)
    if ('kind' in operation) return operation
    if (operation.state === 'issued_unattempted') throw new SafeCommandPreconditionError('unsupported_contract', operation.identity)
    return this.outcome(operation)
  }

  async execute(identity: SafeIdentityV1, invocation: SafeRecoveryInvocation, run: SafeRecoveryCore): Promise<SafeOutcomeV1> {
    this.preflight(invocation)
    const operation = await this.lookup(identity, invocation)
    if ('kind' in operation) return operation
    if (operation.state !== 'issued_unattempted') return this.outcome(operation)
    await this.assertExecutionVersion(operation, invocation)
    let acquired: RecoveryAcquire
    try { acquired = await this.ledger.acquire(this.scope(operation.evidence.binding), identity, operation.revision) } catch (error) {
      if (isCrudHttpError(error)) throw error
      return this.resolveLostAuthorityAcknowledgement(operation, invocation, error)
    }
    if (acquired.kind !== 'acquired') return this.outcome(acquired.operation)
    return this.run(acquired.operation, invocation, run)
  }

  async retryProvenRollback(identity: SafeIdentityV1, invocation: SafeRecoveryInvocation, proofId: string, expectedRevision: string, run: SafeRecoveryCore): Promise<SafeOutcomeV1> {
    this.preflight(invocation)
    const operation = await this.lookup(identity, invocation)
    if ('kind' in operation) return operation
    await this.assertExecutionVersion(operation, invocation)
    let acquired: RecoveryAcquire
    try { acquired = await this.ledger.retryProvenRollback(this.scope(operation.evidence.binding), operation, proofId, expectedRevision) } catch (error) {
      if (isCrudHttpError(error)) throw error
      return this.resolveLostAuthorityAcknowledgement(operation, invocation, error)
    }
    if (acquired.kind !== 'acquired') return this.outcome(acquired.operation)
    return this.run(acquired.operation, invocation, run)
  }

  async reconcile(identity: SafeIdentityV1, invocation: SafeRecoveryInvocation): Promise<SafeOutcomeV1> {
    const operation = await this.lookup(identity, invocation)
    if ('kind' in operation) return operation
    if (!['domain_committed', 'effects_pending'].includes(operation.state)) return this.outcome(operation)
    let acquired: RecoveryAcquire
    try { acquired = await this.ledger.claimReconciliation(this.scope(operation.evidence.binding), operation) } catch (error) {
      if (isCrudHttpError(error)) throw error
      return { kind: 'unverifiable', identity, attempt: operation.attempt, commit: 'proven' }
    }
    if (acquired.kind !== 'acquired') return this.outcome(acquired.operation)
    return this.dispatch(acquired.operation, invocation)
  }

  private async run(reserved: RecoveryOperation, invocation: SafeRecoveryInvocation, run: SafeRecoveryCore): Promise<SafeOutcomeV1> {
    const key = ownerKey(reserved)
    locallyActiveOwners.add(key)
    try { return await this.runOwned(reserved, invocation, run) } finally { locallyActiveOwners.delete(key) }
  }

  private async runOwned(reserved: RecoveryOperation, invocation: SafeRecoveryInvocation, run: SafeRecoveryCore): Promise<SafeOutcomeV1> {
    const scope = this.scope(reserved.evidence.binding)
    let current = reserved
    let committed = false
    try {
      current = await this.ledger.transition(scope, current, 'executing', current.evidence)
      const authority = current
      await run({
        operation: current,
        prepare: async (effectiveInput, transactionalEm) => {
          canonicalizeSafeIntent(effectiveInput)
          current = await this.ledger.transition(scope, current, 'executing', { ...current.evidence, effectiveInput }, transactionalEm)
        },
        acknowledgeRollback: async (proofId) => {
          current = await this.ledger.transition(scope, authority, 'rolled_back_proven', { ...authority.evidence, rollbackProofId: proofId })
          committed = false
        },
        commit: async (result, stages, transactionalEm) => {
          if (committed) throw new Error('[internal] Duplicate recovery domain checkpoint')
          const contract = this.contracts.historical(current.evidence.binding)
          const value = contract.validateResult(result)
          canonicalizeSafeIntent(value)
          const ids = new Set<string>()
          const plan = stages.map((raw, ordinal) => {
            const stage = recoveryStageSchema.parse(raw)
            if (stage.ordinal !== ordinal || ids.has(stage.id) || !['not_started', 'suppressed'].includes(stage.state)) throw new Error('[internal] Invalid recovery effect plan')
            canonicalizeSafeIntent(stage.payload)
            contract.validateStage(stage)
            ids.add(stage.id)
            return stage
          })
          const evidence = recoveryEvidenceSchema.parse({ ...current.evidence, result: value, stages: plan })
          const checkpoint = await this.ledger.transition(scope, current, 'domain_committed', evidence, transactionalEm)
          current = checkpoint
          committed = true
        },
      })
    } catch {
      if (current.state === 'rolled_back_proven') return this.outcome(current)
      if (!committed) {
        try { current = await this.ledger.transition(scope, current, 'outcome_unknown', current.evidence) } catch (transitionError) {
          reportRecoveryDiagnostic('persist_domain_unknown', transitionError, {
            commandId: invocation.commandId,
            namespaceId: reserved.identity.namespaceId,
            operationId: reserved.identity.operationId,
            attempt: reserved.attempt,
          })
        }
        return { kind: 'unknown', identity: reserved.identity, attempt: reserved.attempt, phase: 'domain' }
      }
      return { kind: 'unknown', identity: reserved.identity, attempt: reserved.attempt, phase: 'domain' }
    }
    if (!committed) {
      try { await this.ledger.transition(scope, current, 'outcome_unknown', current.evidence) } catch (transitionError) {
        reportRecoveryDiagnostic('persist_uncommitted_unknown', transitionError, {
          commandId: invocation.commandId,
          namespaceId: reserved.identity.namespaceId,
          operationId: reserved.identity.operationId,
          attempt: reserved.attempt,
        })
      }
      return { kind: 'unknown', identity: reserved.identity, attempt: reserved.attempt, phase: 'domain' }
    }
    try { return await this.reconcile(reserved.identity, invocation) } catch {
      return { kind: 'unverifiable', identity: reserved.identity, attempt: reserved.attempt, commit: 'proven' }
    }
  }

  private async dispatch(initial: RecoveryOperation, invocation: SafeRecoveryInvocation): Promise<SafeOutcomeV1> {
    let current = initial
    const scope = this.scope(current.evidence.binding)
    const contract = this.contracts.historical(current.evidence.binding)
    for (let ordinal = 0; ordinal < current.evidence.stages.length; ordinal += 1) {
      const stage = current.evidence.stages[ordinal]
      if (stage.state === 'publisher_returned' || stage.state === 'suppressed') continue
      if (!['not_started', 'not_dispatched'].includes(stage.state)) return this.outcome(current)
      try {
        contract.validateStage(stage)
      } catch {
        const rejected = current.evidence.stages.map((entry, index) => index === ordinal ? { ...entry, state: 'not_dispatched' as const, proofId: randomUUID() } : entry)
        try {
          current = await this.ledger.transition(scope, current, 'effects_pending', { ...current.evidence, stages: rejected })
          current = await this.ledger.releaseReconciliation(scope, current)
          return { kind: 'unverifiable', identity: current.identity, attempt: current.attempt, commit: 'proven' }
        } catch {
          return { kind: 'unknown', identity: current.identity, attempt: current.attempt, phase: 'delivery' }
        }
      }
      const stages = current.evidence.stages.map((entry, index) => index === ordinal ? { ...entry, state: 'dispatching' as const } : entry)
      try {
        current = await this.ledger.transition(scope, current, 'effects_pending', { ...current.evidence, stages })
      } catch {
        return { kind: 'unknown', identity: current.identity, attempt: current.attempt, phase: 'delivery' }
      }
      let quiescenceProof: string | null = null
      try {
        const receipt = await contract.publishStage(stage, invocation.ctx)
        if (receipt?.kind === 'quiescent') {
          if (typeof receipt.proofId !== 'string' || !receipt.proofId.length) throw new Error('[internal] Invalid publisher quiescence receipt')
          quiescenceProof = receipt.proofId
        }
      } catch {
        const unknownStages = current.evidence.stages.map((entry, index) => index === ordinal ? { ...entry, state: 'unknown' as const } : entry)
        try { current = await this.ledger.transition(scope, current, 'outcome_unknown', { ...current.evidence, stages: unknownStages }) } catch (transitionError) {
          reportRecoveryDiagnostic('persist_delivery_unknown', transitionError, {
            commandId: invocation.commandId,
            namespaceId: current.identity.namespaceId,
            operationId: current.identity.operationId,
            attempt: current.attempt,
          })
        }
        return { kind: 'unknown', identity: current.identity, attempt: current.attempt, phase: 'delivery' }
      }
      const receipts = current.evidence.stages.map((entry, index) => index === ordinal ? { ...entry, state: 'publisher_returned' as const, proofId: quiescenceProof } : entry)
      try {
        current = await this.ledger.transition(scope, current, 'effects_pending', { ...current.evidence, stages: receipts })
      } catch {
        if (quiescenceProof) {
          try { await this.ledger.recordRetiringQuiescence(scope, current, quiescenceProof) } catch (proofError) {
            reportRecoveryDiagnostic('record_retiring_quiescence', proofError, {
              commandId: invocation.commandId,
              namespaceId: current.identity.namespaceId,
              operationId: current.identity.operationId,
              attempt: current.attempt,
            })
          }
        }
        return { kind: 'unknown', identity: current.identity, attempt: current.attempt, phase: 'delivery' }
      }
    }
    try {
      current = await this.ledger.transition(scope, current, 'completed', current.evidence)
      return this.outcome(current)
    } catch {
      return { kind: 'unknown', identity: current.identity, attempt: current.attempt, phase: 'delivery' }
    }
  }

  private async lookup(rawIdentity: SafeIdentityV1, invocation: SafeRecoveryInvocation): Promise<RecoveryOperation | ExpiredRecovery> {
    const identity = safeIdentityV1Schema.parse(rawIdentity)
    const currentContract = this.contracts.current(invocation)
    const currentBinding = recoveryBindingSchema.parse(await currentContract.authorizeCurrent(invocation))
    this.bindingMatchesInvocation(currentBinding, invocation, currentContract)
    const scope = this.scope(currentBinding)
    const metadata = await beforeRecoveryAuthority(() => this.ledger.readMetadata(scope, identity))
    const contract = this.contracts.historical(metadata.versions)
    const binding = { ...currentBinding, ...metadata.versions }
    const intent = buildSafeRecoveryIntent(invocation, contract.normalize(invocation))
    let matches: boolean
    try {
      matches = await this.keys.compare(scope, metadata.keyId, domain, this.bytes(identity, metadata.generation, binding, intent), metadata.fingerprint)
    } catch {
      throw new SafeCommandPreconditionError('historical_key_missing')
    }
    if (!matches) throw new SafeCommandPreconditionError('identity_mismatch')
    if (metadata.resultExpired) return { kind: 'result_expired', identity, attempt: metadata.attempt }
    return beforeRecoveryAuthority(() => this.ledger.read(scope, identity))
  }

  private async assertExecutionVersion(operation: RecoveryOperation, invocation: SafeRecoveryInvocation): Promise<void> {
    const current = this.contracts.current(invocation)
    const versions = { contractId: current.id, contractVersion: current.version, normalizerVersion: current.normalizerVersion, intentManifestVersion: current.intentManifestVersion, resultCodec: current.resultCodec }
    if (canonicalizeSafeIntent(versions) !== canonicalizeSafeIntent(operation.versions)) throw new SafeCommandPreconditionError('protocol_unready')
    await this.assertContractReady(current)
  }

  private async assertContractReady(contract: SafeRecoveryContract): Promise<void> {
    try {
      if (await contract.isReady()) return
    } catch (readinessError) {
      reportRecoveryDiagnostic('contract_readiness_check', readinessError, {
        commandId: contract.commandId,
        contractId: contract.id,
      })
    }
    throw new SafeCommandPreconditionError('protocol_unready')
  }

  private async resolveLostAuthorityAcknowledgement(previous: RecoveryOperation, invocation: SafeRecoveryInvocation, error: unknown): Promise<SafeOutcomeV1> {
    let observed: RecoveryOperation | ExpiredRecovery
    try { observed = await this.lookup(previous.identity, invocation) } catch {
      return { kind: 'unverifiable', identity: previous.identity, attempt: Math.max(1, previous.attempt + 1), commit: 'unknown' }
    }
    if ('kind' in observed) return observed
    if (observed.state === previous.state && observed.revision === previous.revision) throw recoveryReadinessError(error)
    return this.outcome(observed)
  }

  private bytes(identity: SafeIdentityV1, generation: number, binding: RecoveryBinding, intent: unknown): string {
    return canonicalizeSafeIntent({ protocol: 'command-recovery/v1', identity, generation, binding, intent })
  }

  private scope(binding: RecoveryBinding): RecoveryScope {
    return recoveryScopeSchema.parse({ tenantId: binding.tenantId, organizationId: binding.organizationId })
  }

  private preflight(invocation: SafeRecoveryInvocation): void {
    if (invocation.ctx.transactionLifetime || invocation.ctx.transactionalEm) throw new SafeCommandPreconditionError('unsupported_ambient')
    if (invocation.ctx.operationId) throw new SafeCommandPreconditionError('identity_mismatch')
  }

  private bindingMatchesInvocation(binding: RecoveryBinding, invocation: SafeRecoveryInvocation, contract: SafeRecoveryContract): void {
    const auth = invocation.ctx.auth
    const tenantId = auth?.tenantId ?? invocation.ctx.tenantId
    const organizationId = invocation.ctx.selectedOrganizationId
    if (!tenantId || binding.tenantId !== tenantId.toLowerCase() || binding.organizationId !== organizationId?.toLowerCase() && !(binding.organizationId === null && organizationId === null)) throw new SafeCommandPreconditionError('unsupported_scope')
    if (!auth && (!invocation.ctx.systemActor || binding.principal.kind !== 'service')) throw new SafeCommandPreconditionError('unsupported_scope')
    if (auth?.isApiKey && !auth.keyId) throw new SafeCommandPreconditionError('unsupported_contract')
    if (auth && (binding.principal.subjectId !== auth.sub || binding.principal.kind !== (auth.isApiKey ? 'api_key' : 'user') || binding.principal.credentialId !== (auth.isApiKey ? auth.keyId ?? null : null))) throw new SafeCommandPreconditionError('identity_mismatch')
    if (binding.principal.actorId !== (invocation.ctx.runAs?.actorUserId ?? null) || binding.principal.onBehalfOfId !== (invocation.ctx.runAs?.onBehalfOfUserId ?? null) || binding.principal.delegationSource !== (invocation.ctx.runAs?.source ?? null)) throw new SafeCommandPreconditionError('identity_mismatch')
    if (binding.commandId !== invocation.commandId || binding.mode !== invocation.mode || binding.realm !== invocation.realm || binding.sourceLogId !== invocation.sourceLogId || binding.contractId !== contract.id || binding.contractVersion !== contract.version || binding.normalizerVersion !== contract.normalizerVersion || binding.intentManifestVersion !== contract.intentManifestVersion || binding.resultCodec !== contract.resultCodec) throw new SafeCommandPreconditionError('unsupported_contract')
  }

  private outcome(operation: RecoveryOperation): SafeOutcomeV1 {
    const identity = operation.identity
    const attempt = Math.max(1, operation.attempt)
    if (operation.state === 'completed') {
      try {
        const result = this.contracts.historical(operation.versions).validateResult(operation.evidence.result)
        canonicalizeSafeIntent(result)
        return { kind: 'completed', identity, attempt, result, resultCodec: operation.evidence.binding.resultCodec }
      } catch { return { kind: 'unverifiable', identity, attempt, commit: 'proven' } }
    }
    if (operation.state === 'rolled_back_proven' && operation.evidence.rollbackProofId) return { kind: 'rolled_back', identity, attempt, proofId: operation.evidence.rollbackProofId, expectedRevision: operation.revision }
    if (operation.state === 'outcome_unknown') return { kind: 'unknown', identity, attempt, phase: operation.evidence.stages.some((stage) => stage.state === 'unknown' || stage.state === 'dispatching') ? 'delivery' : 'domain' }
    if (operation.state === 'domain_committed' || operation.state === 'effects_pending') return { kind: 'committed_tail', identity, attempt, pending: true, unknownDelivery: operation.evidence.stages.some((stage) => stage.state === 'unknown' || stage.state === 'dispatching') }
    if (operation.owner && locallyActiveOwners.has(ownerKey(operation))) return { kind: 'active', identity, attempt }
    return { kind: 'unknown', identity, attempt, phase: 'domain' }
  }
}
