import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import { safeOutcomeV1Schema, type SafeIdentityV1 } from './safe-recovery-contract'

export const recoveryScopeSchema = z.object({
  tenantId: z.string().uuid().transform((value) => value.toLowerCase()),
  organizationId: z.string().uuid().transform((value) => value.toLowerCase()).nullable(),
}).strict()

export type RecoveryScope = z.infer<typeof recoveryScopeSchema>

export const recoveryBindingSchema = recoveryScopeSchema.extend({
  realm: z.string().min(1),
  commandId: z.string().min(1),
  mode: z.enum(['execute', 'redo', 'undo']),
  sourceLogId: z.string().uuid().nullable(),
  principal: z.object({
    kind: z.enum(['user', 'api_key', 'service']),
    subjectId: z.string().min(1),
    credentialId: z.string().nullable(),
    actorId: z.string().nullable(),
    onBehalfOfId: z.string().nullable(),
    delegationSource: z.string().nullable(),
  }).strict(),
  contractId: z.string().min(1),
  contractVersion: z.string().min(1),
  normalizerVersion: z.string().min(1),
  intentManifestVersion: z.string().min(1),
  resultCodec: z.string().min(1),
}).strict()

export type RecoveryBinding = z.infer<typeof recoveryBindingSchema>

export const recoveryVersionsSchema = recoveryBindingSchema.pick({ contractId: true, contractVersion: true, normalizerVersion: true, intentManifestVersion: true, resultCodec: true })
export type RecoveryVersions = z.infer<typeof recoveryVersionsSchema>

export const recoveryStageSchema = z.object({
  id: z.string().uuid(),
  entry: z.number().int().nonnegative(),
  ordinal: z.number().int().nonnegative(),
  kind: z.enum(['domain_event', 'query_index', 'coverage_refresh', 'cache_invalidation', 'after_execute']),
  moduleId: z.string().min(1),
  codec: z.string().min(1),
  payload: z.unknown(),
  state: z.enum(['not_started', 'suppressed', 'dispatching', 'publisher_returned', 'not_dispatched', 'unknown']),
  proofId: z.string().nullable(),
}).strict()

export type RecoveryStage = z.infer<typeof recoveryStageSchema>

export const recoveryEvidenceSchema = z.object({
  binding: recoveryBindingSchema,
  intent: z.unknown(),
  effectiveInput: z.unknown().optional(),
  result: z.unknown().optional(),
  stages: z.array(recoveryStageSchema),
  outcome: safeOutcomeV1Schema.optional(),
  rollbackProofId: z.string().min(1).optional(),
  attemptHistory: z.array(z.object({ attempt: z.number().int().positive(), proofId: z.string().min(1), revision: z.string().min(1) }).strict()).default([]),
}).strict()

export type RecoveryEvidence = z.infer<typeof recoveryEvidenceSchema>

export type RecoveryOperationState =
  | 'issued_unattempted'
  | 'reserved'
  | 'executing'
  | 'outcome_unknown'
  | 'domain_committed'
  | 'effects_pending'
  | 'completed'
  | 'rolled_back_proven'

export type RecoveryOperation = {
  identity: SafeIdentityV1
  state: RecoveryOperationState
  generation: number
  revision: string
  attempt: number
  owner: string | null
  dispatchStageId: string | null
  quiescenceProofId: string | null
  keyId: string
  fingerprint: string
  versions: RecoveryVersions
  evidence: RecoveryEvidence
}

export type RecoveryOperationMetadata = Omit<RecoveryOperation, 'evidence'> & { resultExpired: boolean }

export type RecoveryAcquire =
  | { kind: 'acquired'; operation: RecoveryOperation }
  | { kind: 'existing'; operation: RecoveryOperation }

export interface CommandOperationLedger {
  readonly protocol: 'command-recovery/v1'
  assertLegacyWriteAllowed(scope: RecoveryScope | null, commandId: string, mode: RecoveryBinding['mode']): Promise<void>
  issue(binding: RecoveryBinding, keyId: string, fingerprint: (identity: SafeIdentityV1, generation: number) => Promise<string>, evidence: RecoveryEvidence): Promise<RecoveryOperation>
  readMetadata(scope: RecoveryScope, identity: SafeIdentityV1): Promise<RecoveryOperationMetadata>
  read(scope: RecoveryScope, identity: SafeIdentityV1): Promise<RecoveryOperation>
  acquire(scope: RecoveryScope, identity: SafeIdentityV1, expectedRevision: string): Promise<RecoveryAcquire>
  lockForDomain(scope: RecoveryScope, operation: RecoveryOperation, transactionalEm: EntityManager): Promise<void>
  transition(scope: RecoveryScope, operation: RecoveryOperation, state: RecoveryOperationState, evidence: RecoveryEvidence, transactionalEm?: EntityManager): Promise<RecoveryOperation>
  recordRetiringQuiescence(scope: RecoveryScope, operation: RecoveryOperation, proofId: string): Promise<void>
  beginRetirement(scope: RecoveryScope, namespaceId: string): Promise<void>
  finishRetirement(scope: RecoveryScope, namespaceId: string): Promise<boolean>
  releaseReconciliation(scope: RecoveryScope, operation: RecoveryOperation): Promise<RecoveryOperation>
  claimReconciliation(scope: RecoveryScope, operation: RecoveryOperation): Promise<RecoveryAcquire>
  retryProvenRollback(scope: RecoveryScope, operation: RecoveryOperation, proofId: string, expectedRevision: string): Promise<RecoveryAcquire>
}

export interface CommandRecoveryPurposeKeys {
  currentForIssuance(scope: RecoveryScope): Promise<{ keyId: string; algorithm: 'HMAC-SHA256'; canonicalizerVersion: '1' }>
  compute(scope: RecoveryScope, keyId: string, domain: string, canonicalBytes: string): Promise<string>
  compare(scope: RecoveryScope, keyId: string, domain: string, canonicalBytes: string, expected: string): Promise<boolean>
  canRetainReferences(scope: RecoveryScope, keyIds: readonly string[]): Promise<boolean>
}
