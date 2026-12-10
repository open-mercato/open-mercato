import crypto from 'node:crypto'
import type { EnterpriseKmsScopeKind } from '../data/entities'
import { EnterpriseKmsError } from './errors'

export const CANONICAL_CONTEXT_VERSION = 1 as const
export const DEK_BYTE_LENGTH = 32
const AZURE_FRAME_MAGIC = Buffer.from('OMDEK001', 'ascii')
export const AZURE_CONTEXT_FRAME_LENGTH = AZURE_FRAME_MAGIC.length + DEK_BYTE_LENGTH + 32 // 72 bytes

export type EnvelopeScopeContextInput = {
  deploymentNamespace: string
  scopeKind: EnterpriseKmsScopeKind
  logicalKeyId: string
  generation: number
  driverId: string
  kekIdentity: string
}

export type CanonicalEnvelopeContext = {
  readonly version: typeof CANONICAL_CONTEXT_VERSION
  readonly deploymentNamespace: string
  readonly scopeKind: EnterpriseKmsScopeKind
  readonly logicalKeyId: string
  readonly generation: number
  readonly driverId: string
  readonly kekIdentity: string
  /** Deterministic UTF-8 JSON encoding used as AAD on GCP KMS and hashed for AWS/Azure. */
  readonly canonical: string
  /** UTF-8 bytes of `canonical` (<= 64 KiB, suitable for GCP KMS additionalAuthenticatedData). */
  readonly aadBytes: Buffer
  /** 64-character lowercase SHA-256 hex digest of `canonical`. */
  readonly digestHex: string
  /** 32-byte raw SHA-256 digest of `canonical`. */
  readonly digestBytes: Buffer
  /** Non-secret, opaque AWS KMS EncryptionContext (safe for CloudTrail audit logs). */
  readonly awsEncryptionContext: Readonly<Record<string, string>>
}

export function inferScopeKind(logicalKeyId: string): EnterpriseKmsScopeKind {
  return logicalKeyId.startsWith('system:') ? 'system' : 'tenant'
}

export function buildCanonicalEnvelopeContext(input: EnvelopeScopeContextInput): CanonicalEnvelopeContext {
  if (!input.deploymentNamespace.trim()) {
    throw new EnterpriseKmsError('context_mismatch', '[internal] deploymentNamespace is required for envelope context.')
  }
  if (!input.logicalKeyId.trim()) {
    throw new EnterpriseKmsError('context_mismatch', '[internal] logicalKeyId is required for envelope context.')
  }
  if (!Number.isSafeInteger(input.generation) || input.generation < 1) {
    throw new EnterpriseKmsError('context_mismatch', '[internal] generation must be a positive integer.')
  }
  if (!input.driverId.trim() || !input.kekIdentity.trim()) {
    throw new EnterpriseKmsError('context_mismatch', '[internal] driverId and kekIdentity are required for envelope context.')
  }

  const canonical = JSON.stringify({
    v: CANONICAL_CONTEXT_VERSION,
    ns: input.deploymentNamespace,
    sk: input.scopeKind,
    id: input.logicalKeyId,
    gen: input.generation,
    drv: input.driverId,
    kek: input.kekIdentity,
  })
  const aadBytes = Buffer.from(canonical, 'utf8')
  const digestBytes = crypto.createHash('sha256').update(aadBytes).digest()
  const digestHex = digestBytes.toString('hex')
  const awsEncryptionContext = Object.freeze({
    om_kms_ctx_v: String(CANONICAL_CONTEXT_VERSION),
    om_kms_ctx_sha256: digestHex,
  })

  return Object.freeze({
    version: CANONICAL_CONTEXT_VERSION,
    deploymentNamespace: input.deploymentNamespace,
    scopeKind: input.scopeKind,
    logicalKeyId: input.logicalKeyId,
    generation: input.generation,
    driverId: input.driverId,
    kekIdentity: input.kekIdentity,
    canonical,
    aadBytes,
    digestHex,
    digestBytes,
    awsEncryptionContext,
  })
}

export function assertValidDekBytes(bytes: Buffer): void {
  if (!Buffer.isBuffer(bytes) || bytes.length !== DEK_BYTE_LENGTH) {
    throw new EnterpriseKmsError('invalid_dek', '[internal] Unwrapped DEK must be exactly 32 bytes.')
  }
}

/**
 * Pack a fixed-length 72-byte frame (`OMDEK001` || 32-byte DEK || 32-byte context SHA-256)
 * for KEK wrap algorithms without native AAD (Azure Key Vault RSA-OAEP-256).
 */
export function packContextBoundDekFrame(dekBytes: Buffer, context: CanonicalEnvelopeContext): Buffer {
  assertValidDekBytes(dekBytes)
  return Buffer.concat([AZURE_FRAME_MAGIC, dekBytes, context.digestBytes])
}

/**
 * Verify and unpack a 72-byte context-bound DEK frame, rejecting any truncated frame,
 * unknown format marker, or cross-scope / cross-generation context digest mismatch.
 */
export function unpackContextBoundDekFrame(frame: Buffer, expectedContext: CanonicalEnvelopeContext): Buffer {
  if (!Buffer.isBuffer(frame) || frame.length !== AZURE_CONTEXT_FRAME_LENGTH) {
    throw new EnterpriseKmsError(
      'envelope_corrupted',
      '[internal] Unwrapped context-bound DEK frame has an invalid byte length.',
    )
  }
  const magic = frame.subarray(0, AZURE_FRAME_MAGIC.length)
  if (!crypto.timingSafeEqual(magic, AZURE_FRAME_MAGIC)) {
    throw new EnterpriseKmsError(
      'envelope_corrupted',
      '[internal] Unwrapped context-bound DEK frame has an unrecognized format marker.',
    )
  }
  const dek = Buffer.from(frame.subarray(AZURE_FRAME_MAGIC.length, AZURE_FRAME_MAGIC.length + DEK_BYTE_LENGTH))
  const embeddedDigest = frame.subarray(AZURE_FRAME_MAGIC.length + DEK_BYTE_LENGTH)
  if (!crypto.timingSafeEqual(embeddedDigest, expectedContext.digestBytes)) {
    throw new EnterpriseKmsError(
      'context_mismatch',
      '[internal] Unwrapped DEK frame context digest does not match the requested scope.',
    )
  }
  return dek
}
