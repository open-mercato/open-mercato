import crypto from 'node:crypto'
import { decryptWithAesGcm } from '@open-mercato/shared/lib/encryption/aes'
import { resolveWriteDek, type KmsService } from '@open-mercato/shared/lib/encryption/kms'
import {
  DEK_BYTE_LENGTH,
  assertValidDekBytes,
  buildCanonicalEnvelopeContext,
  inferScopeKind,
  type CanonicalEnvelopeContext,
} from './context'
import {
  DEFAULT_OPERATION_DEADLINE_MS,
  assertWrapMatchesContext,
  type EnterpriseEnvelopeAdapter,
} from './envelope-runtime'
import { EnterpriseKmsError, requireEnterpriseKmsEnabled } from './errors'
import type { KeyStorePoolHandle } from './pool'
import type { EnterpriseKeyStore, EnvelopeRecord, MaintenanceCheckpointRecord } from './store'

export type RewrapSource =
  | {
      kind: 'envelope-adapter'
      profileName: string
      adapter: EnterpriseEnvelopeAdapter
    }
  | {
      kind: 'legacy-kms'
      profileName: 'vault' | 'derived'
      driverId: string
      service: KmsService
      scopeIds: ReadonlyArray<string>
    }

export type RewrapOperationOptions = {
  store: EnterpriseKeyStore
  source: RewrapSource
  targetProfileName: string
  targetAdapter: EnterpriseEnvelopeAdapter
  dryRun?: boolean
  ackOfflineFence?: boolean
  resumeCheckpointId?: string
  recoveryArtifactRef?: string | null
  /** Optional sample ciphertexts keyed by logicalKeyId to verify authenticated decrypt pre-activation. */
  sampleCiphertexts?: ReadonlyMap<string, ReadonlyArray<string>>
  operationDeadlineMs?: number
  env?: Record<string, string | undefined>
}

export type RewrapOperationResult = {
  mode: 'dry-run' | 'applied'
  kind: 'adopt' | 'rewrap'
  checkpointId: string | null
  sourceProfile: string
  targetProfile: string
  deploymentNamespace: string
  baseEpoch: number
  targetEpoch: number
  verifiedScopes: number
  stagedEnvelopeIds: string[]
  status: 'preview-ok' | 'activated'
}

export type KmsMaintenanceStatusReport = {
  checkpoint: MaintenanceCheckpointRecord
  bindingStatus: string | null
  bindingEpoch: number | null
  activeDriverId: string | null
  activeProfileId: string | null
}

function decodeBase64Dek(base64: string): Buffer {
  const bytes = Buffer.from(base64, 'base64')
  if (bytes.length !== DEK_BYTE_LENGTH || bytes.toString('base64') !== base64) {
    throw new EnterpriseKmsError('invalid_dek', '[internal] Source KMS returned a malformed DEK.')
  }
  return bytes
}

async function runWithDeadline<T>(
  deadlineMs: number,
  fn: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), deadlineMs)
  try {
    return await fn(controller.signal)
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Execute offline KMS adoption (from Vault/derived) or cross-profile / KEK-rollover / cross-namespace
 * rewrap following the stage -> verify fresh target unwrap -> atomic CAS activation protocol.
 *
 * `dryRun: true` is strictly read-only with respect to both application data and PostgreSQL DEK tables.
 */
export async function runKmsRewrap(options: RewrapOperationOptions): Promise<RewrapOperationResult> {
  requireEnterpriseKmsEnabled(options.env)
  const deadlineMs = options.operationDeadlineMs ?? DEFAULT_OPERATION_DEADLINE_MS
  const dryRun = options.dryRun === true
  const isAdopt = options.source.kind === 'legacy-kms'
  const kind: 'adopt' | 'rewrap' = isAdopt ? 'adopt' : 'rewrap'

  if (!dryRun && options.ackOfflineFence !== true) {
    throw new EnterpriseKmsError(
      'checkpoint_conflict',
      '[internal] Offline writer fence acknowledgement (--ack-offline-fence) is required before applying KMS rewrap.',
    )
  }

  const existingBinding = await options.store.getBinding()
  let checkpoint: MaintenanceCheckpointRecord | null = null
  if (options.resumeCheckpointId) {
    checkpoint = await options.store.getCheckpoint(options.resumeCheckpointId)
    if (!checkpoint) {
      throw new EnterpriseKmsError('checkpoint_conflict', '[internal] Requested maintenance checkpoint was not found.')
    }
    if (checkpoint.status === 'activated' || checkpoint.status === 'discarded') {
      throw new EnterpriseKmsError('checkpoint_conflict', `[internal] Checkpoint is already ${checkpoint.status}.`)
    }
    if (
      checkpoint.sourceProfile !== options.source.profileName
      || checkpoint.targetProfile !== options.targetProfileName
      || checkpoint.targetDriverId !== options.targetAdapter.driverId
      || checkpoint.deploymentNamespace !== options.targetAdapter.deploymentNamespace
    ) {
      throw new EnterpriseKmsError(
        'checkpoint_conflict',
        '[internal] Checkpoint source/target profile or namespace does not match resume arguments.',
      )
    }
    if (existingBinding && existingBinding.epoch !== checkpoint.baseEpoch) {
      throw new EnterpriseKmsError(
        'epoch_mismatch',
        '[internal] Deployment KMS binding epoch changed since checkpoint creation.',
      )
    }
    if (existingBinding?.status === 'fenced' && existingBinding.maintenanceCheckpointId !== checkpoint.id) {
      throw new EnterpriseKmsError(
        'checkpoint_conflict',
        '[internal] Deployment KMS binding is fenced by a different maintenance checkpoint.',
      )
    }
  } else if (existingBinding?.status === 'fenced') {
    throw new EnterpriseKmsError(
      'maintenance_fenced',
      '[internal] Deployment KMS binding is already fenced; pass --resume <run-id> or discard safely first.',
    )
  }

  // Probe target adapter reachability & wrap/unwrap capability before touching storage
  await runWithDeadline(deadlineMs, (signal) => options.targetAdapter.probe({ signal, deadlineMs }))

  const sourceDriverId = options.source.kind === 'legacy-kms'
    ? options.source.driverId
    : options.source.adapter.driverId
  const targetNs = options.targetAdapter.deploymentNamespace

  type ScopePlan = {
    logicalKeyId: string
    scopeKind: 'tenant' | 'system'
    generation: number
    dekBytes: Buffer
  }

  const scopePlans: ScopePlan[] = []
  const unissuedScopes: Array<{ logicalKeyId: string; scopeKind: 'tenant' | 'system' }> = []
  try {
    let baseEpoch: number
    let targetEpoch: number

    if (options.source.kind === 'legacy-kms') {
      if (existingBinding && existingBinding.status === 'active') {
        throw new EnterpriseKmsError(
          'binding_mismatch',
          '[internal] Database already has an active Enterprise KMS binding; use envelope rewrap instead of legacy adoption.',
        )
      }
      baseEpoch = existingBinding?.epoch ?? 1
      targetEpoch = baseEpoch + 1
      const compareStrings = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)
      const sortedScopes = [...new Set(options.source.scopeIds)].sort(compareStrings)
      if (sortedScopes.length === 0) {
        throw new EnterpriseKmsError('scope_not_registered', '[internal] No scopes supplied for KMS adoption.')
      }
      for (const logicalKeyId of sortedScopes) {
        options.source.service.invalidateDek?.(logicalKeyId)
        const dek = await resolveWriteDek(options.source.service, logicalKeyId, { createIfMissing: false })
        if (!dek || dek.tenantId !== logicalKeyId) {
          throw new EnterpriseKmsError(
            'custody_unverified',
            '[internal] Legacy source KMS could not supply the authoritative DEK for an in-scope key.',
          )
        }
        const dekBytes = decodeBase64Dek(dek.key)
        scopePlans.push({
          logicalKeyId,
          scopeKind: inferScopeKind(logicalKeyId),
          generation: 1,
          dekBytes,
        })
      }
    } else {
      if (!existingBinding) {
        throw new EnterpriseKmsError('binding_missing', '[internal] No active deployment KMS binding exists to rewrap.')
      }
      if (existingBinding.driverId !== options.source.adapter.driverId) {
        throw new EnterpriseKmsError(
          'binding_mismatch',
          '[internal] Active binding driver does not match the declared source profile driver.',
        )
      }
      baseEpoch = existingBinding.epoch
      targetEpoch = baseEpoch + 1

      const sourceNs = options.source.adapter.deploymentNamespace
      const scopes = await options.store.listScopes(sourceNs)
      if (scopes.length === 0) {
        throw new EnterpriseKmsError('scope_not_registered', '[internal] Source namespace has no registered scopes.')
      }

      for (const scope of scopes) {
        if (scope.status === 'never_issued') {
          unissuedScopes.push({ logicalKeyId: scope.logicalKeyId, scopeKind: scope.scopeKind })
          continue
        }
        const active = await options.store.getActiveEnvelope(sourceNs, scope.logicalKeyId)
        if (!active?.envelope) {
          throw new EnterpriseKmsError(
            'envelope_missing',
            '[internal] Active scope is missing its authoritative source DEK envelope.',
          )
        }
        const envRecord = active.envelope
        const sourceContext = buildCanonicalEnvelopeContext({
          deploymentNamespace: envRecord.deploymentNamespace,
          scopeKind: envRecord.scopeKind,
          logicalKeyId: envRecord.logicalKeyId,
          generation: envRecord.generation,
          driverId: envRecord.driverId,
          kekIdentity: envRecord.kekRef,
        })
        if (envRecord.contextDigest !== sourceContext.digestHex) {
          throw new EnterpriseKmsError('context_mismatch', '[internal] Source envelope context digest mismatch.')
        }
        const unwrapped = await runWithDeadline(deadlineMs, (signal) =>
          (options.source as Extract<RewrapSource, { kind: 'envelope-adapter' }>).adapter.unwrap({
            wrappedBlob: envRecord.wrappedDekBlob,
            kekRef: envRecord.kekRef,
            wrapFormat: envRecord.wrapFormat,
            context: sourceContext,
            signal,
            deadlineMs,
          }),
        )
        assertValidDekBytes(unwrapped)
        scopePlans.push({
          logicalKeyId: scope.logicalKeyId,
          scopeKind: scope.scopeKind,
          generation: envRecord.generation,
          dekBytes: unwrapped,
        })
      }
    }

    // Verify any sample application ciphertexts authenticate cleanly under source DEKs
    if (options.sampleCiphertexts) {
      for (const plan of scopePlans) {
        const samples = options.sampleCiphertexts.get(plan.logicalKeyId)
        if (!samples?.length) continue
        const dekBase64 = plan.dekBytes.toString('base64')
        for (const ciphertext of samples) {
          if (decryptWithAesGcm(ciphertext, dekBase64) === null) {
            throw new EnterpriseKmsError(
              'custody_unverified',
              '[internal] Source DEK failed authenticated decryption of sample application ciphertext.',
            )
          }
        }
      }
    }

    if (checkpoint) {
      const compareStrings = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)
      const expectedSet = [...checkpoint.scopeInventory].sort(compareStrings)
      const currentSet = scopePlans.map((p) => p.logicalKeyId).sort(compareStrings)
      if (JSON.stringify(expectedSet) !== JSON.stringify(currentSet)) {
        throw new EnterpriseKmsError(
          'checkpoint_conflict',
          '[internal] Scope inventory changed since checkpoint creation.',
        )
      }
    }

    if (dryRun) {
      return {
        mode: 'dry-run',
        kind,
        checkpointId: null,
        sourceProfile: options.source.profileName,
        targetProfile: options.targetProfileName,
        deploymentNamespace: targetNs,
        baseEpoch,
        targetEpoch,
        verifiedScopes: scopePlans.length,
        stagedEnvelopeIds: [],
        status: 'preview-ok',
      }
    }

    // Create checkpoint & fence active binding before staging target wrappers
    if (!checkpoint) {
      checkpoint = await options.store.createCheckpoint({
        kind,
        sourceProfile: options.source.profileName,
        sourceDriverId,
        targetProfile: options.targetProfileName,
        targetDriverId: options.targetAdapter.driverId,
        deploymentNamespace: targetNs,
        baseEpoch,
        targetEpoch,
        scopeInventory: scopePlans.map((p) => p.logicalKeyId),
        recoveryArtifactRef: options.recoveryArtifactRef ?? null,
      })
    }

    if (existingBinding) {
      if (existingBinding.status !== 'fenced') {
        await options.store.fenceBinding({
          expectedEpoch: baseEpoch,
          reason: `${kind}-in-progress`,
          checkpointId: checkpoint.id,
        })
      }
    } else {
      await options.store.initializeFencedBinding({
        deploymentNamespace: targetNs,
        driverId: options.targetAdapter.driverId,
        profileId: options.targetProfileName,
        settingsRevision: options.targetAdapter.settingsRevision,
        allowedKekRefs: [...options.targetAdapter.allowedKekRefs],
        reason: 'adopt-in-progress',
        checkpointId: checkpoint.id,
      })
    }

    const stagedEnvelopeIds: string[] = []
    const usedKekRefs = new Set<string>(options.targetAdapter.allowedKekRefs)

    for (const plan of scopePlans) {
      const scope = await options.store.registerScope({
        deploymentNamespace: targetNs,
        scopeKind: plan.scopeKind,
        logicalKeyId: plan.logicalKeyId,
      })

      const reusable = await options.store.findStagedEnvelope({
        deploymentNamespace: targetNs,
        logicalKeyId: plan.logicalKeyId,
        generation: plan.generation,
        bindingEpoch: targetEpoch,
      })
      let staged: EnvelopeRecord
      let targetContext: CanonicalEnvelopeContext
      if (
        reusable
        && reusable.scopeId === scope.id
        && reusable.driverId === options.targetAdapter.driverId
        && reusable.profileId === options.targetProfileName
        && reusable.settingsRevision === options.targetAdapter.settingsRevision
      ) {
        staged = reusable
        targetContext = buildCanonicalEnvelopeContext({
          deploymentNamespace: targetNs,
          scopeKind: plan.scopeKind,
          logicalKeyId: plan.logicalKeyId,
          generation: plan.generation,
          driverId: options.targetAdapter.driverId,
          kekIdentity: reusable.kekRef,
        })
        if (reusable.contextDigest !== targetContext.digestHex) {
          throw new EnterpriseKmsError('context_mismatch', '[internal] Resumed staged envelope context digest mismatch.')
        }
      } else {
        const initialContext = buildCanonicalEnvelopeContext({
          deploymentNamespace: targetNs,
          scopeKind: plan.scopeKind,
          logicalKeyId: plan.logicalKeyId,
          generation: plan.generation,
          driverId: options.targetAdapter.driverId,
          kekIdentity: options.targetAdapter.kekIdentity,
        })
        let wrapped = await runWithDeadline(deadlineMs, (signal) =>
          options.targetAdapter.wrap({ dekBytes: plan.dekBytes, context: initialContext, signal, deadlineMs }),
        )
        targetContext = wrapped.kekRef === initialContext.kekIdentity
          ? initialContext
          : buildCanonicalEnvelopeContext({
              deploymentNamespace: targetNs,
              scopeKind: plan.scopeKind,
              logicalKeyId: plan.logicalKeyId,
              generation: plan.generation,
              driverId: options.targetAdapter.driverId,
              kekIdentity: wrapped.kekRef,
            })
        if (targetContext !== initialContext) {
          const contextForRewrap = targetContext
          wrapped = await runWithDeadline(deadlineMs, (signal) =>
            options.targetAdapter.wrap({ dekBytes: plan.dekBytes, context: contextForRewrap, signal, deadlineMs }),
          )
          assertWrapMatchesContext(wrapped, contextForRewrap)
        }
        staged = await options.store.stageEnvelope({
          scopeId: scope.id,
          deploymentNamespace: targetNs,
          scopeKind: plan.scopeKind,
          logicalKeyId: plan.logicalKeyId,
          generation: plan.generation,
          wrapperRevision: await options.store.nextWrapperRevision(targetNs, plan.logicalKeyId, plan.generation),
          driverId: options.targetAdapter.driverId,
          profileId: options.targetProfileName,
          settingsRevision: options.targetAdapter.settingsRevision,
          kekRef: wrapped.kekRef,
          wrapFormat: wrapped.wrapFormat,
          contextDigest: targetContext.digestHex,
          wrappedDekBlob: wrapped.wrappedBlob,
          bindingEpoch: targetEpoch,
        })
      }
      usedKekRefs.add(staged.kekRef)

      // Mandatory fresh read-back verification through target profile (bypassing any cache)
      const verifiedBytes = await runWithDeadline(deadlineMs, (signal) =>
        options.targetAdapter.unwrap({
          wrappedBlob: staged.wrappedDekBlob,
          kekRef: staged.kekRef,
          wrapFormat: staged.wrapFormat,
          context: targetContext,
          signal,
          deadlineMs,
        }),
      )
      assertValidDekBytes(verifiedBytes)
      if (!crypto.timingSafeEqual(verifiedBytes, plan.dekBytes)) {
        throw new EnterpriseKmsError(
          'custody_unverified',
          '[internal] Target profile unwrapped bytes did not match source DEK during staged rewrap verification.',
        )
      }

      if (options.sampleCiphertexts) {
        const samples = options.sampleCiphertexts.get(plan.logicalKeyId)
        if (samples?.length) {
          const verifiedBase64 = verifiedBytes.toString('base64')
          for (const ciphertext of samples) {
            if (decryptWithAesGcm(ciphertext, verifiedBase64) === null) {
              throw new EnterpriseKmsError(
                'custody_unverified',
                '[internal] Target-unwrapped DEK failed authenticated decryption of sample ciphertext.',
              )
            }
          }
        }
      }

      stagedEnvelopeIds.push(staged.id)
    }

    for (const unissued of unissuedScopes) {
      await options.store.registerScope({
        deploymentNamespace: targetNs,
        scopeKind: unissued.scopeKind,
        logicalKeyId: unissued.logicalKeyId,
      })
    }

    await options.store.updateCheckpoint(checkpoint.id, {
      status: 'verifying',
      summary: { verifiedScopes: scopePlans.length, stagedCount: stagedEnvelopeIds.length },
    })

    await options.store.activateStagedEnvelopesAndBinding({
      checkpointId: checkpoint.id,
      expectedEpoch: baseEpoch,
      targetEpoch,
      deploymentNamespace: targetNs,
      driverId: options.targetAdapter.driverId,
      profileId: options.targetProfileName,
      settingsRevision: options.targetAdapter.settingsRevision,
      allowedKekRefs: [...usedKekRefs],
      stagedEnvelopeIds,
    })

    return {
      mode: 'applied',
      kind,
      checkpointId: checkpoint.id,
      sourceProfile: options.source.profileName,
      targetProfile: options.targetProfileName,
      deploymentNamespace: targetNs,
      baseEpoch,
      targetEpoch,
      verifiedScopes: scopePlans.length,
      stagedEnvelopeIds,
      status: 'activated',
    }
  } finally {
    for (const plan of scopePlans) plan.dekBytes.fill(0)
  }
}

/**
 * Safely discard an unactivated staging checkpoint and lift the maintenance fence ONLY when
 * no application ciphertext or lookup hash has been rewritten. Once a DEK rotation has committed
 * any rewrite (`ciphertextRewritten === true`), discarding is strictly forbidden so writers stay
 * fenced and both generations remain intact for resume or quarantined backup recovery.
 */
export async function discardKmsMaintenanceCheckpoint(
  store: EnterpriseKeyStore,
  checkpointId: string,
  env: Record<string, string | undefined> = process.env,
): Promise<{ discardedEnvelopes: number; checkpointId: string }> {
  requireEnterpriseKmsEnabled(env)
  const checkpoint = await store.getCheckpoint(checkpointId)
  if (!checkpoint) {
    throw new EnterpriseKmsError('checkpoint_conflict', '[internal] Maintenance checkpoint not found.')
  }
  if (checkpoint.status === 'activated') {
    throw new EnterpriseKmsError(
      'checkpoint_conflict',
      '[internal] Activated checkpoint cannot be discarded; perform a verified reverse rewrap or rotation.',
    )
  }
  if (checkpoint.ciphertextRewritten) {
    throw new EnterpriseKmsError(
      'maintenance_fenced',
      '[internal] Cannot discard staging or reopen source serving after application ciphertext has been rewritten. Resume under the pinned checkpoint or restore the pre-rotation backup to a quarantined target.',
    )
  }
  const discardedEnvelopes = await store.discardStagedEnvelopes(checkpoint.targetEpoch)
  await store.updateCheckpoint(checkpoint.id, {
    status: 'discarded',
    summary: { ...(checkpoint.summary ?? {}), discardedEnvelopes },
  })
  const binding = await store.getBinding()
  const sourceNamespaceUnchanged = checkpoint.kind !== 'adopt' && binding?.deploymentNamespace === checkpoint.deploymentNamespace
  if (!sourceNamespaceUnchanged) {
    await store.removeUnissuedScopes(checkpoint.deploymentNamespace, checkpoint.scopeInventory)
  }
  if (binding && binding.status === 'fenced' && binding.maintenanceCheckpointId === checkpoint.id) {
    if (checkpoint.kind === 'adopt') {
      await store.releaseFenceToUnadopted(binding.epoch, checkpoint.id)
    } else {
      await store.releaseFenceToActive(binding.epoch, checkpoint.id)
    }
  }
  return { discardedEnvelopes, checkpointId: checkpoint.id }
}

export async function getKmsMaintenanceStatus(
  store: EnterpriseKeyStore,
  checkpointId: string,
  env: Record<string, string | undefined> = process.env,
): Promise<KmsMaintenanceStatusReport> {
  requireEnterpriseKmsEnabled(env)
  const checkpoint = await store.getCheckpoint(checkpointId)
  if (!checkpoint) {
    throw new EnterpriseKmsError('checkpoint_conflict', '[internal] Maintenance checkpoint not found.')
  }
  const binding = await store.getBinding()
  return {
    checkpoint,
    bindingStatus: binding?.status ?? null,
    bindingEpoch: binding?.epoch ?? null,
    activeDriverId: binding?.driverId ?? null,
    activeProfileId: binding?.profileId ?? null,
  }
}

/**
 * Legacy adoption must cover every tenant scope that can hold ciphertext; an omitted tenant would
 * otherwise be provisioned a fresh DEK after cutover and its existing rows would become unreadable.
 */
export async function assertAdoptionCoversTenantInventory(
  pool: Pick<KeyStorePoolHandle, 'query'>,
  scopeIds: ReadonlyArray<string>,
): Promise<void> {
  let tenantIds: string[]
  try {
    const result = await pool.query<{ id: string }>('select id::text as id from tenants')
    tenantIds = result.rows.map((row) => row.id)
  } catch (error) {
    if (typeof error === 'object' && error !== null && (error as { code?: unknown }).code === '42P01') return
    throw error
  }
  const requested = new Set(scopeIds)
  const missing = tenantIds.filter((id) => !requested.has(id)).length
  if (missing > 0) {
    throw new EnterpriseKmsError(
      'custody_unverified',
      `[internal] ${missing} tenant scope(s) are missing from --scopes; legacy adoption must cover the complete tenant inventory.`,
    )
  }
}
