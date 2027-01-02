import crypto from 'node:crypto'
import { decryptEntityFieldWithAesGcm, decryptWithAesGcm, type AesGcmAadContext } from '@open-mercato/shared/lib/encryption/aes'
import type { BackupKmsCustodyInventory } from '../../../lib/backup-kms-custody'
import { assertValidDekBytes, buildCanonicalEnvelopeContext } from './context'
import { DEFAULT_OPERATION_DEADLINE_MS, type EnterpriseEnvelopeAdapter } from './envelope-runtime'
import { EnterpriseKmsError, requireEnterpriseKmsEnabled } from './errors'
import { runKmsRewrap } from './rewrap'
import type { EnterpriseKeyStore } from './store'

export type { BackupKmsCustodyInventory } from '../../../lib/backup-kms-custody'

type CustodyStore = Pick<EnterpriseKeyStore, 'getBinding' | 'listScopes' | 'listAllEnvelopes'>

export type VerifyRestoredCustodyOptions = {
  store: CustodyStore
  expectedCustody: BackupKmsCustodyInventory
  /** Read-only source unwrap adapters keyed by driverId (needs ONLY decrypt/unwrap permission). */
  adaptersByDriver?: ReadonlyMap<string, EnterpriseEnvelopeAdapter>
  resolveAdapter?: (reference: { driverId: string; profileId: string; settingsRevision: string }) => Promise<EnterpriseEnvelopeAdapter>
  /** Optional sample encrypted payloads per logicalKeyId to prove end-to-end decryptability. */
  sampleCiphertexts?: ReadonlyMap<string, ReadonlyArray<string | { ciphertext: string; aad?: AesGcmAadContext }>>
  operationDeadlineMs?: number
  env?: Record<string, string | undefined>
}

export type VerifyRestoredCustodyResult = {
  status: 'passed'
  deploymentNamespace: string
  bindingEpoch: number
  verifiedScopes: number
  verifiedEnvelopes: number
  quarantineReleasable: true
}

function sha256Hex(value: Buffer | string): string {
  return crypto.createHash('sha256').update(value).digest('hex')
}

/**
 * Build an authenticated KMS custody inventory for an Enterprise backup manifest directly from
 * PostgreSQL metadata and wrapped blobs — NEVER unwraps any DEK, so a backup-only identity needs
 * zero KMS unwrap permissions and zero plaintext key material touches backup manifests.
 */
export async function buildBackupKmsCustodyInventory(
  store: CustodyStore,
): Promise<BackupKmsCustodyInventory | null> {
  const binding = await store.getBinding()
  if (!binding || binding.status === 'unadopted') return null
  if (binding.status !== 'active' || !binding.driverId || !binding.profileId) {
    throw new EnterpriseKmsError('custody_unverified', '[internal] The KMS binding is fenced or incomplete.')
  }

  const scopes = await store.listScopes(binding.deploymentNamespace)
  const envelopes = await store.listAllEnvelopes(binding.deploymentNamespace)
  const retainedEnvelopes = envelopes.filter((env) => env.status === 'active' || env.status === 'historical')

  const compareStrings = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)
  const drivers = [...new Set([binding.driverId, ...retainedEnvelopes.map((e) => e.driverId)])].sort(compareStrings)
  const wrapFormats = [...new Set(retainedEnvelopes.map((e) => e.wrapFormat))].sort(compareStrings)
  const kekRefs = [...new Set([...binding.allowedKekRefs, ...retainedEnvelopes.map((e) => e.kekRef)])].sort(compareStrings)

  const canonicalPayload = JSON.stringify({
    v: 1,
    binding: {
      status: binding.status,
      deploymentNamespace: binding.deploymentNamespace,
      driverId: binding.driverId,
      profileId: binding.profileId,
      settingsRevision: binding.settingsRevision,
      allowedKekRefs: [...binding.allowedKekRefs].sort(compareStrings),
      epoch: binding.epoch,
    },
    scopes: scopes.map((scope) => ({
      scopeKind: scope.scopeKind,
      logicalKeyId: scope.logicalKeyId,
      status: scope.status,
      activeGeneration: scope.activeGeneration,
      activeWrapperRevision: scope.activeWrapperRevision,
    })),
    envelopes: retainedEnvelopes.map((env) => ({
      scopeKind: env.scopeKind,
      logicalKeyId: env.logicalKeyId,
      generation: env.generation,
      wrapperRevision: env.wrapperRevision,
      driverId: env.driverId,
      profileId: env.profileId,
      settingsRevision: env.settingsRevision,
      bindingEpoch: env.bindingEpoch,
      kekRef: env.kekRef,
      wrapFormat: env.wrapFormat,
      contextDigest: env.contextDigest,
      status: env.status,
      wrappedBlobSha256: sha256Hex(env.wrappedDekBlob),
    })),
  })

  return {
    schemaVersion: 1,
    deploymentNamespace: binding.deploymentNamespace,
    bindingEpoch: binding.epoch,
    activeDriverId: binding.driverId,
    activeProfileId: binding.profileId,
    drivers,
    wrapFormats,
    kekRefs,
    scopeCount: scopes.length,
    envelopeCount: retainedEnvelopes.length,
    inventoryDigest: sha256Hex(canonicalPayload),
  }
}

/**
 * Quarantine gate for an isolated restore: verifies that restored binding/scope/envelope tables
 * match the authenticated manifest inventory digest (detecting any tampering or truncation),
 * proves unwrap custody for every active & retained envelope via read-only source adapters,
 * and validates authenticated decryption of any sample application ciphertexts.
 *
 * Throws `EnterpriseKmsError('custody_unverified', ...)` on any mismatch or missing cloud access
 * so the restored database remains quarantined.
 */
export async function verifyRestoredKmsCustody(
  options: VerifyRestoredCustodyOptions,
): Promise<VerifyRestoredCustodyResult> {
  requireEnterpriseKmsEnabled(options.env)
  const deadlineMs = options.operationDeadlineMs ?? DEFAULT_OPERATION_DEADLINE_MS

  const actual = await buildBackupKmsCustodyInventory(options.store)
  if (!actual) {
    throw new EnterpriseKmsError(
      'custody_unverified',
      '[internal] Restored database is missing its expected Enterprise KMS binding and envelope inventory.',
    )
  }
  const expectedDigestBuf = Buffer.from(options.expectedCustody.inventoryDigest, 'hex')
  const actualDigestBuf = Buffer.from(actual.inventoryDigest, 'hex')
  if (
    expectedDigestBuf.length !== actualDigestBuf.length
    || !crypto.timingSafeEqual(expectedDigestBuf, actualDigestBuf)
    || actual.deploymentNamespace !== options.expectedCustody.deploymentNamespace
    || actual.bindingEpoch !== options.expectedCustody.bindingEpoch
    || actual.activeDriverId !== options.expectedCustody.activeDriverId
    || actual.activeProfileId !== options.expectedCustody.activeProfileId
    || actual.scopeCount !== options.expectedCustody.scopeCount
    || actual.envelopeCount !== options.expectedCustody.envelopeCount
    || JSON.stringify(actual.drivers) !== JSON.stringify(options.expectedCustody.drivers)
    || JSON.stringify(actual.wrapFormats) !== JSON.stringify(options.expectedCustody.wrapFormats)
    || JSON.stringify(actual.kekRefs) !== JSON.stringify(options.expectedCustody.kekRefs)
  ) {
    throw new EnterpriseKmsError(
      'custody_unverified',
      '[internal] Restored KMS binding or envelope inventory digest does not match the authenticated backup manifest.',
    )
  }

  const scopes = await options.store.listScopes(actual.deploymentNamespace)
  const envelopes = await options.store.listAllEnvelopes(actual.deploymentNamespace)
  const retainedEnvelopes = envelopes.filter((envelope) => envelope.status === 'active' || envelope.status === 'historical')
  const activeScopes = scopes.filter((scope) => scope.status === 'active')
  const verifiedScopes = new Set<string>()
  let verifiedEnvelopes = 0

  const activeScopesById = new Map(activeScopes.map((scope) => [scope.id, scope]))
  for (const envelope of retainedEnvelopes) {
    const adapter = options.resolveAdapter
      ? await options.resolveAdapter(envelope)
      : options.adaptersByDriver?.get(envelope.driverId)
    if (!adapter) {
      throw new EnterpriseKmsError(
        'custody_unverified',
        `[internal] Missing source KMS unwrap adapter for driver ${envelope.driverId}; restore must remain quarantined.`,
      )
    }
    const context = buildCanonicalEnvelopeContext({
      deploymentNamespace: envelope.deploymentNamespace,
      scopeKind: envelope.scopeKind,
      logicalKeyId: envelope.logicalKeyId,
      generation: envelope.generation,
      driverId: envelope.driverId,
      kekIdentity: envelope.kekRef,
    })
    if (envelope.contextDigest !== context.digestHex) {
      throw new EnterpriseKmsError('custody_unverified', '[internal] Restored envelope context digest mismatch.')
    }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), deadlineMs)
    let dekBytes: Buffer
    try {
      dekBytes = await adapter.unwrap({
        wrappedBlob: envelope.wrappedDekBlob,
        kekRef: envelope.kekRef,
        wrapFormat: envelope.wrapFormat,
        context,
        signal: controller.signal,
        deadlineMs,
      })
    } catch (error) {
      throw new EnterpriseKmsError(
        'custody_unverified',
        '[internal] Source KMS unwrap failed during restore custody verification; restore must remain quarantined.',
        { cause: error },
      )
    } finally {
      clearTimeout(timer)
    }
    try {
      assertValidDekBytes(dekBytes)
      verifiedEnvelopes += 1
      const scope = activeScopesById.get(envelope.scopeId)
      if (
        envelope.status === 'active' && scope
        && envelope.scopeKind === scope.scopeKind
        && envelope.logicalKeyId === scope.logicalKeyId
        && envelope.generation === scope.activeGeneration
        && envelope.wrapperRevision === scope.activeWrapperRevision
      ) {
        const samples = options.sampleCiphertexts?.get(scope.logicalKeyId) ?? []
        const dekBase64 = dekBytes.toString('base64')
        for (const sample of samples) {
          const plaintext = typeof sample === 'string'
            ? decryptWithAesGcm(sample, dekBase64)
            : (sample.aad
                ? decryptEntityFieldWithAesGcm(sample.ciphertext, dekBase64, sample.aad)
                : decryptWithAesGcm(sample.ciphertext, dekBase64))
          if (plaintext === null) {
            throw new EnterpriseKmsError(
              'custody_unverified',
              '[internal] Restored application ciphertext failed authenticated decrypt under restored DEK.',
            )
          }
        }
        verifiedScopes.add(scope.id)
      }
    } finally {
      dekBytes.fill(0)
    }
  }

  if (verifiedScopes.size !== activeScopes.length) {
    throw new EnterpriseKmsError(
      'custody_unverified',
      '[internal] Not every active restored encryption scope had a verified DEK envelope.',
    )
  }

  return {
    status: 'passed',
    deploymentNamespace: actual.deploymentNamespace,
    bindingEpoch: actual.bindingEpoch,
    verifiedScopes: verifiedScopes.size,
    verifiedEnvelopes,
    quarantineReleasable: true,
  }
}

/**
 * Restore to a different cloud provider or deployment namespace while still quarantined:
 * first validates source custody against the original backup manifest context, then rewraps
 * every scope under the destination profile before quarantine can be released.
 */
export async function verifyAndRewrapQuarantinedRestore(options: {
  store: EnterpriseKeyStore
  expectedCustody: BackupKmsCustodyInventory
  sourceProfileName: string
  sourceAdapter: EnterpriseEnvelopeAdapter
  targetProfileName: string
  targetAdapter: EnterpriseEnvelopeAdapter
  sampleCiphertexts?: ReadonlyMap<string, ReadonlyArray<string>>
  operationDeadlineMs?: number
  env?: Record<string, string | undefined>
}) {
  await verifyRestoredKmsCustody({
    store: options.store,
    expectedCustody: options.expectedCustody,
    adaptersByDriver: new Map([[options.sourceAdapter.driverId, options.sourceAdapter]]),
    sampleCiphertexts: options.sampleCiphertexts,
    operationDeadlineMs: options.operationDeadlineMs,
    env: options.env,
  })
  return runKmsRewrap({
    store: options.store,
    source: {
      kind: 'envelope-adapter',
      profileName: options.sourceProfileName,
      adapter: options.sourceAdapter,
    },
    targetProfileName: options.targetProfileName,
    targetAdapter: options.targetAdapter,
    dryRun: false,
    ackOfflineFence: true,
    sampleCiphertexts: options.sampleCiphertexts,
    operationDeadlineMs: options.operationDeadlineMs,
    env: options.env,
  })
}
