import crypto from 'node:crypto'
import { buildCanonicalEnvelopeContext } from '@open-mercato/enterprise/modules/encryption_keys/lib/index'
import {
  GCP_KMS_DRIVER_ID,
  GCP_KMS_WRAP_FORMAT,
  crc32c,
  createGcpKmsEnvelopeAdapter,
  gcpKmsDriverSettingsSchema,
  kmsDriver,
  type GcpKmsClientLike,
} from '../index'

const CRYPTO_KEY = 'projects/acme-prod-123/locations/europe-west3/keyRings/mercato/cryptoKeys/tenant-kek'
const CRYPTO_KEY_V1 = `${CRYPTO_KEY}/cryptoKeyVersions/1`
const CRYPTO_KEY_V2 = `${CRYPTO_KEY}/cryptoKeyVersions/2`
const FOREIGN_KEY_V1 = 'projects/other-prod-999/locations/us-central1/keyRings/other/cryptoKeys/kek/cryptoKeyVersions/1'

function createFakeGcpKmsClient() {
  const versionKeys = new Map<string, Buffer>([
    ['1', crypto.randomBytes(32)],
    ['2', crypto.randomBytes(32)],
  ])
  const state = {
    primaryVersion: '1',
    corruptResponseCrc: false,
    unverifiedPlaintextCrc: false,
    disabledVersion: null as string | null,
    lastDecryptResource: '',
  }

  const client: GcpKmsClientLike = {
    async encrypt(req) {
      const pt = Buffer.from(req.plaintext)
      const aad = Buffer.from(req.additionalAuthenticatedData)
      const verifiedPt = req.plaintextCrc32c.value === crc32c(pt)
      const verifiedAad = req.additionalAuthenticatedDataCrc32c.value === crc32c(aad)
      const ver = req.name.includes('/cryptoKeyVersions/')
        ? req.name.split('/cryptoKeyVersions/')[1]
        : state.primaryVersion
      if (state.disabledVersion === ver) throw new Error('FAILED_PRECONDITION: CryptoKeyVersion is DISABLED')
      const kek = versionKeys.get(ver)!
      const iv = crypto.randomBytes(12)
      const cipher = crypto.createCipheriv('aes-256-gcm', kek, iv)
      cipher.setAAD(aad)
      const enc = Buffer.concat([cipher.update(pt), cipher.final()])
      const tag = cipher.getAuthTag()
      const versionByte = Buffer.from([Number(ver)])
      const ciphertext = Buffer.concat([versionByte, iv, tag, enc])
      const ctCrc = crc32c(ciphertext)
      return [
        {
          name: `${CRYPTO_KEY}/cryptoKeyVersions/${ver}`,
          ciphertext,
          ciphertextCrc32c: { value: state.corruptResponseCrc ? ctCrc ^ 1 : ctCrc },
          verifiedPlaintextCrc32c: state.unverifiedPlaintextCrc ? false : verifiedPt,
          verifiedAdditionalAuthenticatedDataCrc32c: verifiedAad,
        },
      ]
    },
    async decrypt(req) {
      state.lastDecryptResource = req.name
      const ct = Buffer.from(req.ciphertext)
      const aad = Buffer.from(req.additionalAuthenticatedData)
      if (req.ciphertextCrc32c.value !== crc32c(ct) || req.additionalAuthenticatedDataCrc32c.value !== crc32c(aad)) {
        throw new Error('INVALID_ARGUMENT: CRC32C check failed')
      }
      const ver = String(ct[0])
      if (state.disabledVersion === ver) throw new Error('FAILED_PRECONDITION: CryptoKeyVersion is DISABLED')
      const kek = versionKeys.get(ver)
      if (!kek) throw new Error('NOT_FOUND')
      const iv = ct.subarray(1, 13)
      const tag = ct.subarray(13, 29)
      const enc = ct.subarray(29)
      const decipher = crypto.createDecipheriv('aes-256-gcm', kek, iv)
      decipher.setAAD(aad)
      decipher.setAuthTag(tag)
      const plaintext = Buffer.concat([decipher.update(enc), decipher.final()])
      const ptCrc = crc32c(plaintext)
      return [
        {
          plaintext,
          plaintextCrc32c: { value: state.corruptResponseCrc ? ptCrc ^ 1 : ptCrc },
        },
      ]
    },
    async close() {},
  }

  return { client, state }
}

describe('@open-mercato/enterprise-kms-driver-gcp', () => {
  beforeEach(() => {
    process.env.OM_ENABLE_ENTERPRISE_MODULES = 'true'
  })

  it('computes RFC 3720 Castagnoli CRC32C accurately', () => {
    expect(crc32c(Buffer.from('123456789', 'ascii'))).toBe(0xe3069283)
  })

  it('validates CryptoKey and explicitKeyVersion settings and rejects invalid resources', () => {
    const validPrimary = gcpKmsDriverSettingsSchema.safeParse({
      cryptoKeyName: CRYPTO_KEY,
      deploymentNamespace: 'prod-eu',
    })
    expect(validPrimary.success).toBe(true)
    if (validPrimary.success) {
      expect(validPrimary.data.encryptResourceName).toBe(CRYPTO_KEY)
    }

    const validExplicit = gcpKmsDriverSettingsSchema.safeParse({
      cryptoKeyName: CRYPTO_KEY,
      explicitKeyVersion: 2,
      deploymentNamespace: 'prod-eu',
    })
    expect(validExplicit.success).toBe(true)
    if (validExplicit.success) {
      expect(validExplicit.data.encryptResourceName).toBe(CRYPTO_KEY_V2)
    }

    const bad = gcpKmsDriverSettingsSchema.safeParse({
      cryptoKeyName: 'not-a-gcp-resource',
      deploymentNamespace: 'prod-eu',
    })
    expect(bad.success).toBe(false)
    expect(kmsDriver.id).toBe(GCP_KMS_DRIVER_ID)
    expect(kmsDriver.edition).toBe('enterprise')
  })

  it('handles primary version rotation, historical version unwrap via parent CryptoKey, AAD, and CRC32C checks', async () => {
    const { client, state } = createFakeGcpKmsClient()
    const parsed = gcpKmsDriverSettingsSchema.safeParse({
      cryptoKeyName: CRYPTO_KEY,
      deploymentNamespace: 'prod-eu',
    })
    expect(parsed.success).toBe(true)
    if (!parsed.success) return

    const adapter = createGcpKmsEnvelopeAdapter(parsed.data, { client })
    await expect(adapter.probe({ signal: new AbortController().signal, deadlineMs: 3_000 })).resolves.toBeUndefined()

    // Wrap under primary version 1
    const dek1 = crypto.randomBytes(32)
    const ctxV1 = buildCanonicalEnvelopeContext({
      deploymentNamespace: 'prod-eu',
      scopeKind: 'tenant',
      logicalKeyId: 'tenant-1',
      generation: 1,
      driverId: GCP_KMS_DRIVER_ID,
      kekIdentity: CRYPTO_KEY_V1,
    })
    const wrappedV1 = await adapter.wrap({
      dekBytes: dek1,
      context: ctxV1,
      signal: new AbortController().signal,
      deadlineMs: 3_000,
    })
    expect(wrappedV1.kekRef).toBe(CRYPTO_KEY_V1)
    expect(wrappedV1.wrapFormat).toBe(GCP_KMS_WRAP_FORMAT)

    // Rotate primary version to 2; historical v1 envelope MUST still decrypt via parent CryptoKey!
    state.primaryVersion = '2'
    const unwrappedV1 = await adapter.unwrap({
      wrappedBlob: wrappedV1.wrappedBlob,
      kekRef: wrappedV1.kekRef,
      wrapFormat: wrappedV1.wrapFormat,
      context: ctxV1,
      signal: new AbortController().signal,
      deadlineMs: 3_000,
    })
    expect(unwrappedV1.equals(dek1)).toBe(true)
    expect(state.lastDecryptResource).toBe(CRYPTO_KEY)

    // Wrong AAD (cross-scope swap) fails decryption
    const wrongCtx = buildCanonicalEnvelopeContext({
      deploymentNamespace: 'prod-eu',
      scopeKind: 'tenant',
      logicalKeyId: 'tenant-2',
      generation: 1,
      driverId: GCP_KMS_DRIVER_ID,
      kekIdentity: CRYPTO_KEY_V1,
    })
    await expect(
      adapter.unwrap({
        wrappedBlob: wrappedV1.wrappedBlob,
        kekRef: wrappedV1.kekRef,
        wrapFormat: wrappedV1.wrapFormat,
        context: wrongCtx,
        signal: new AbortController().signal,
        deadlineMs: 3_000,
      }),
    ).rejects.toMatchObject({ code: 'unwrap_failed' })

    // Foreign CryptoKey outside allowlist fails before RPC
    await expect(
      adapter.unwrap({
        wrappedBlob: wrappedV1.wrappedBlob,
        kekRef: FOREIGN_KEY_V1,
        wrapFormat: wrappedV1.wrapFormat,
        context: ctxV1,
        signal: new AbortController().signal,
        deadlineMs: 3_000,
      }),
    ).rejects.toMatchObject({ code: 'kek_not_allowed' })

    // Corrupted response CRC32C fails closed on both wrap and unwrap
    state.corruptResponseCrc = true
    await expect(
      adapter.wrap({ dekBytes: dek1, context: ctxV1, signal: new AbortController().signal, deadlineMs: 3_000 }),
    ).rejects.toMatchObject({ code: 'wrap_failed' })
    await expect(
      adapter.unwrap({
        wrappedBlob: wrappedV1.wrappedBlob,
        kekRef: wrappedV1.kekRef,
        wrapFormat: wrappedV1.wrapFormat,
        context: ctxV1,
        signal: new AbortController().signal,
        deadlineMs: 3_000,
      }),
    ).rejects.toMatchObject({ code: 'unwrap_failed' })
    state.corruptResponseCrc = false

    // Unverified request CRC32C fails closed
    state.unverifiedPlaintextCrc = true
    await expect(
      adapter.wrap({ dekBytes: dek1, context: ctxV1, signal: new AbortController().signal, deadlineMs: 3_000 }),
    ).rejects.toMatchObject({ code: 'wrap_failed' })
    state.unverifiedPlaintextCrc = false

    // Disabled historical version fails closed with sanitized message
    state.disabledVersion = '1'
    const disabledErr = await adapter
      .unwrap({
        wrappedBlob: wrappedV1.wrappedBlob,
        kekRef: wrappedV1.kekRef,
        wrapFormat: wrappedV1.wrapFormat,
        context: ctxV1,
        signal: new AbortController().signal,
        deadlineMs: 3_000,
      })
      .catch((e: unknown) => e)
    expect(disabledErr).toMatchObject({ code: 'unwrap_failed' })
    expect((disabledErr as Error).message).not.toContain('FAILED_PRECONDITION')

    await adapter.close()
  })

  it('pins a context-bound rewrap to the resolved version and accepts every version under the configured CryptoKey', async () => {
    const { client, state } = createFakeGcpKmsClient()
    const parsed = gcpKmsDriverSettingsSchema.safeParse({ cryptoKeyName: CRYPTO_KEY, deploymentNamespace: 'prod-eu' })
    if (!parsed.success) throw new Error('settings should parse')
    const adapter = createGcpKmsEnvelopeAdapter(parsed.data, { client })
    expect(adapter.isKekRefAllowed?.(CRYPTO_KEY_V2)).toBe(true)
    expect(adapter.isKekRefAllowed?.(FOREIGN_KEY_V1)).toBe(false)
    expect(adapter.isKekRefAllowed?.(CRYPTO_KEY)).toBe(false)

    const context = buildCanonicalEnvelopeContext({
      deploymentNamespace: 'prod-eu',
      scopeKind: 'tenant',
      logicalKeyId: crypto.randomUUID(),
      generation: 1,
      driverId: GCP_KMS_DRIVER_ID,
      kekIdentity: CRYPTO_KEY_V1,
    })
    state.primaryVersion = '2'
    const wrapped = await adapter.wrap({
      dekBytes: crypto.randomBytes(32),
      context,
      signal: new AbortController().signal,
      deadlineMs: 1_000,
    })
    expect(wrapped.kekRef).toBe(CRYPTO_KEY_V1)
    await adapter.close()
  })

  it('restricts apiEndpoint to canonical Google KMS hosts and gates loopback behind allowInsecureLocalEndpoint', () => {
    const allowedCanonical = [
      'cloudkms.googleapis.com',
      'cloudkms.googleapis.com:443',
      'cloudkms.mtls.googleapis.com',
      'cloudkms.mtls.googleapis.com:443',
      'europe-west3-cloudkms.googleapis.com',
      'europe-west3-cloudkms.googleapis.com:443',
      'europe-west3-cloudkms.mtls.googleapis.com',
      'cloudkms.europe-west3.rep.googleapis.com',
      'cloudkms.europe-west3.mtls.rep.googleapis.com',
      'private.googleapis.com',
      'restricted.googleapis.com',
      'cloudkms.p.googleapis.com',
      'cloudkms-prod.p.googleapis.com',
      'cloudkms-prod-psc.p.googleapis.com:443',
    ]
    for (const apiEndpoint of allowedCanonical) {
      const res = gcpKmsDriverSettingsSchema.safeParse({
        cryptoKeyName: CRYPTO_KEY,
        deploymentNamespace: 'prod-eu',
        apiEndpoint,
      })
      expect(res.success).toBe(true)
    }

    for (const [input, expected] of [
      ['cloudkms.googleapis.com ', 'cloudkms.googleapis.com'],
      [' cloudkms.googleapis.com', 'cloudkms.googleapis.com'],
      ['  europe-west3-cloudkms.googleapis.com:443  ', 'europe-west3-cloudkms.googleapis.com:443'],
    ] as const) {
      const res = gcpKmsDriverSettingsSchema.safeParse({
        cryptoKeyName: CRYPTO_KEY,
        deploymentNamespace: 'prod-eu',
        apiEndpoint: input,
      })
      expect(res.success).toBe(true)
      if (res.success) {
        expect(res.data.apiEndpoint).toBe(expected)
      }
    }

    const rejected = [
      '   ',
      'attacker.example.com',
      'cloudkms.googleapis.com.evil.com',
      'evil-cloudkms.googleapis.com:8443',
      'prod-cloudkms.p.googleapis.com',
      'cloudkms.googleapis.com:80',
      'https://cloudkms.googleapis.com',
      'http://localhost:8080',
      'user@cloudkms.googleapis.com',
      'cloudkms.googleapis.com/v1',
      'cloudkms.googleapis.com?x=1',
      'cloudkms.googleapis.com#frag',
      'cloudkms.googleapis.com extra',
      'localhost',
      'localhost:8080',
      '127.0.0.1:8080',
      '[::1]:8080',
    ]
    for (const apiEndpoint of rejected) {
      const res = gcpKmsDriverSettingsSchema.safeParse({
        cryptoKeyName: CRYPTO_KEY,
        deploymentNamespace: 'prod-eu',
        apiEndpoint,
      })
      expect(res.success).toBe(false)
    }

    for (const apiEndpoint of ['localhost:8080', '127.0.0.1:9000', '[::1]:9000', 'localhost']) {
      const res = gcpKmsDriverSettingsSchema.safeParse({
        cryptoKeyName: CRYPTO_KEY,
        deploymentNamespace: 'dev-local',
        apiEndpoint,
        allowInsecureLocalEndpoint: true,
      })
      expect(res.success).toBe(true)
    }

    for (const badLocal of ['localhost:0', 'localhost:65536', 'attacker.example.com:8080', 'http://127.0.0.1:8080']) {
      const res = gcpKmsDriverSettingsSchema.safeParse({
        cryptoKeyName: CRYPTO_KEY,
        deploymentNamespace: 'dev-local',
        apiEndpoint: badLocal,
        allowInsecureLocalEndpoint: true,
      })
      expect(res.success).toBe(false)
    }

    // Adapter itself enforces apiEndpoint allowlist even if schema parsing is bypassed
    const { client } = createFakeGcpKmsClient()
    const valid = gcpKmsDriverSettingsSchema.safeParse({
      cryptoKeyName: CRYPTO_KEY,
      deploymentNamespace: 'prod-eu',
    })
    if (!valid.success) throw new Error('expected valid settings')

    expect(() =>
      createGcpKmsEnvelopeAdapter(
        { ...valid.data, apiEndpoint: 'attacker.example.com:443' },
        { client },
      ),
    ).toThrow(expect.objectContaining({ code: 'kek_not_allowed' }))

    expect(() =>
      createGcpKmsEnvelopeAdapter(
        { ...valid.data, apiEndpoint: '127.0.0.1:8080', allowInsecureLocalEndpoint: false },
        { client },
      ),
    ).toThrow(expect.objectContaining({ code: 'kek_not_allowed' }))
  })
})
