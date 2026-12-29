import crypto from 'node:crypto'
import { KeyManagementServiceClient } from '@google-cloud/kms'
import { z } from 'zod'
import {
  DEK_BYTE_LENGTH,
  EnterpriseKmsError,
  assertValidDekBytes,
  defineEnterpriseEnvelopeKmsDriver,
  requireEnterpriseKmsEnabled,
  type EnterpriseEnvelopeAdapter,
} from '@open-mercato/enterprise/modules/encryption_keys/lib/index'
import { crc32c } from './crc32c'

export { crc32c } from './crc32c'

export const GCP_KMS_DRIVER_ID = 'open-mercato/gcp-kms'
export const GCP_KMS_WRAP_FORMAT = 'gcp-kms-v1' as const

const CRYPTO_KEY_PATTERN =
  /^projects\/([a-z0-9][a-z0-9-]{4,29})\/locations\/([a-z0-9-]+)\/keyRings\/([A-Za-z0-9_-]{1,63})\/cryptoKeys\/([A-Za-z0-9_-]{1,63})$/
const CRYPTO_KEY_VERSION_PATTERN =
  /^(projects\/[a-z0-9][a-z0-9-]{4,29}\/locations\/[a-z0-9-]+\/keyRings\/[A-Za-z0-9_-]{1,63}\/cryptoKeys\/[A-Za-z0-9_-]{1,63})\/cryptoKeyVersions\/([1-9]\d*)$/
const IDENTIFIER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

export function parseGcpCryptoKeyName(value: string): {
  name: string
  project: string
  location: string
  keyRing: string
  cryptoKey: string
} | null {
  const match = CRYPTO_KEY_PATTERN.exec(value.trim())
  if (!match) return null
  return {
    name: match[0],
    project: match[1],
    location: match[2],
    keyRing: match[3],
    cryptoKey: match[4],
  }
}

export function parseGcpCryptoKeyVersionName(value: string): {
  versionName: string
  parentCryptoKey: string
  version: string
} | null {
  const match = CRYPTO_KEY_VERSION_PATTERN.exec(value.trim())
  if (!match) return null
  return {
    versionName: match[0],
    parentCryptoKey: match[1],
    version: match[2],
  }
}

const CANONICAL_GCP_KMS_HOSTS = new Set([
  'cloudkms.googleapis.com',
  'cloudkms.mtls.googleapis.com',
  'private.googleapis.com',
  'restricted.googleapis.com',
])
const REGIONAL_GCP_KMS_HOST_PATTERN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?-cloudkms(?:\.mtls)?\.googleapis\.com$/
const REP_GCP_KMS_HOST_PATTERN = /^cloudkms\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.(?:mtls\.)?rep\.googleapis\.com$/
const PSC_GCP_KMS_HOST_PATTERN = /^cloudkms(?:-[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)?\.p\.googleapis\.com$/
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])

export function parseAllowedGcpApiEndpoint(
  value: string,
  options: { allowInsecureLocalEndpoint?: boolean } = {},
): string | null {
  const trimmed = value.trim()
  if (trimmed.length === 0 || /[\s@/?#\\]/.test(trimmed) || trimmed.includes('://')) {
    return null
  }
  let rawHost: string
  let portStr: string | undefined
  if (trimmed.startsWith('[')) {
    const ipv6Match = /^(\[::1\])(?::(\d+))?$/i.exec(trimmed)
    if (!ipv6Match) return null
    rawHost = ipv6Match[1]
    portStr = ipv6Match[2]
  } else {
    const hostPortMatch = /^([^:[\]]+)(?::(\d+))?$/.exec(trimmed)
    if (!hostPortMatch) return null
    rawHost = hostPortMatch[1]
    portStr = hostPortMatch[2]
  }

  const host = rawHost.toLowerCase()
  if (portStr !== undefined) {
    if (!/^[1-9]\d{0,4}$/.test(portStr)) return null
    const port = Number.parseInt(portStr, 10)
    if (port < 1 || port > 65535) return null
  }

  if (LOOPBACK_HOSTS.has(host)) {
    if (options.allowInsecureLocalEndpoint !== true) return null
    return portStr ? `${host}:${portStr}` : host
  }

  const isCanonicalGoogleHost =
    CANONICAL_GCP_KMS_HOSTS.has(host)
    || REGIONAL_GCP_KMS_HOST_PATTERN.test(host)
    || REP_GCP_KMS_HOST_PATTERN.test(host)
    || PSC_GCP_KMS_HOST_PATTERN.test(host)

  if (!isCanonicalGoogleHost) return null
  if (portStr !== undefined && portStr !== '443') return null
  return portStr ? `${host}:${portStr}` : host
}

function parseIntSetting(fallback: number, min: number, max: number) {
  return z.preprocess((value) => {
    if (value === undefined || value === null || value === '') return fallback
    if (typeof value === 'string' && /^\d+$/.test(value.trim())) return Number.parseInt(value.trim(), 10)
    return value
  }, z.number().int().min(min).max(max))
}

const rawGcpSettingsSchema = z
  .object({
    cryptoKeyName: z.string().trim().min(1),
    explicitKeyVersion: z.union([z.number().int().positive(), z.string().trim().min(1)]).optional(),
    deploymentNamespace: z.string().trim().regex(IDENTIFIER_PATTERN),
    profileId: z.string().trim().regex(IDENTIFIER_PATTERN).optional(),
    settingsRevision: z.string().trim().min(1).max(64).optional(),
    allowedHistoricalCryptoKeys: z.array(z.string().trim().min(1)).max(64).optional(),
    apiEndpoint: z.string().trim().min(1).optional(),
    requestTimeoutMs: parseIntSetting(5_000, 500, 60_000),
    allowAutoRegisterScope: z.boolean().optional(),
    allowInsecureLocalEndpoint: z.boolean().optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (data.apiEndpoint !== undefined) {
      if (
        !parseAllowedGcpApiEndpoint(data.apiEndpoint, {
          allowInsecureLocalEndpoint: data.allowInsecureLocalEndpoint === true,
        })
      ) {
        ctx.addIssue({ code: 'custom', path: ['apiEndpoint'], message: 'invalid_api_endpoint' })
      }
    }
    const key = parseGcpCryptoKeyName(data.cryptoKeyName)
    if (!key) {
      ctx.addIssue({ code: 'custom', path: ['cryptoKeyName'], message: 'invalid_crypto_key_resource' })
      return
    }
    if (data.explicitKeyVersion !== undefined) {
      if (typeof data.explicitKeyVersion === 'string') {
        if (/^[1-9]\d*$/.test(data.explicitKeyVersion)) {
          // numeric version id under cryptoKeyName
        } else {
          const parsedVer = parseGcpCryptoKeyVersionName(data.explicitKeyVersion)
          if (!parsedVer || parsedVer.parentCryptoKey !== key.name) {
            ctx.addIssue({ code: 'custom', path: ['explicitKeyVersion'], message: 'invalid_key_version' })
          }
        }
      }
    }
    for (let i = 0; i < (data.allowedHistoricalCryptoKeys?.length ?? 0); i += 1) {
      const candidate = data.allowedHistoricalCryptoKeys![i]
      if (!parseGcpCryptoKeyName(candidate) && !parseGcpCryptoKeyVersionName(candidate)) {
        ctx.addIssue({
          code: 'custom',
          path: ['allowedHistoricalCryptoKeys', i],
          message: 'invalid_historical_crypto_key',
        })
      }
    }
  })

export type GcpKmsDriverSettings = {
  cryptoKeyName: string
  encryptResourceName: string
  explicitKeyVersionName?: string
  deploymentNamespace: string
  profileId: string
  settingsRevision: string
  allowedHistoricalCryptoKeys: string[]
  apiEndpoint?: string
  requestTimeoutMs: number
  allowAutoRegisterScope: boolean
  allowInsecureLocalEndpoint?: boolean
}

export const gcpKmsDriverSettingsSchema = {
  safeParse(input: unknown) {
    const parsed = rawGcpSettingsSchema.safeParse(input)
    if (!parsed.success) return parsed
    const allowLocal = parsed.data.allowInsecureLocalEndpoint === true
    const normalizedEndpoint = parsed.data.apiEndpoint
      ? parseAllowedGcpApiEndpoint(parsed.data.apiEndpoint, { allowInsecureLocalEndpoint: allowLocal })
      : undefined
    const key = parseGcpCryptoKeyName(parsed.data.cryptoKeyName)!
    let explicitKeyVersionName: string | undefined
    if (parsed.data.explicitKeyVersion !== undefined) {
      explicitKeyVersionName = typeof parsed.data.explicitKeyVersion === 'number'
        || /^[1-9]\d*$/.test(parsed.data.explicitKeyVersion)
        ? `${key.name}/cryptoKeyVersions/${String(parsed.data.explicitKeyVersion)}`
        : parsed.data.explicitKeyVersion
    }
    const normalized: GcpKmsDriverSettings = {
      cryptoKeyName: key.name,
      encryptResourceName: explicitKeyVersionName ?? key.name,
      ...(explicitKeyVersionName ? { explicitKeyVersionName } : {}),
      deploymentNamespace: parsed.data.deploymentNamespace,
      profileId: parsed.data.profileId ?? 'gcp-kms',
      settingsRevision: parsed.data.settingsRevision ?? 'v1',
      allowedHistoricalCryptoKeys: [...new Set(parsed.data.allowedHistoricalCryptoKeys ?? [])],
      ...(normalizedEndpoint ? { apiEndpoint: normalizedEndpoint } : {}),
      requestTimeoutMs: parsed.data.requestTimeoutMs,
      allowAutoRegisterScope: parsed.data.allowAutoRegisterScope === true,
      allowInsecureLocalEndpoint: allowLocal,
    }
    return { success: true as const, data: normalized }
  },
}

type Crc32cWrapper = { value?: number | string | LongLike | null } | null | undefined
type LongLike = { toNumber(): number }

function readCrc32c(wrapper: Crc32cWrapper): number | null {
  if (!wrapper || wrapper.value === null || wrapper.value === undefined) return null
  if (typeof wrapper.value === 'number') return wrapper.value >>> 0
  if (typeof wrapper.value === 'string' && /^\d+$/.test(wrapper.value)) return Number(wrapper.value) >>> 0
  if (typeof wrapper.value === 'object' && typeof wrapper.value.toNumber === 'function') {
    return wrapper.value.toNumber() >>> 0
  }
  return null
}

export type GcpKmsClientLike = {
  encrypt(
    request: {
      name: string
      plaintext: Uint8Array
      additionalAuthenticatedData: Uint8Array
      plaintextCrc32c: { value: number }
      additionalAuthenticatedDataCrc32c: { value: number }
    },
    callOptions?: { timeout?: number },
  ): Promise<
    [
      {
        name?: string | null
        ciphertext?: Uint8Array | string | null
        ciphertextCrc32c?: Crc32cWrapper
        verifiedPlaintextCrc32c?: boolean | null
        verifiedAdditionalAuthenticatedDataCrc32c?: boolean | null
      },
    ]
  >
  decrypt(
    request: {
      name: string
      ciphertext: Uint8Array
      additionalAuthenticatedData: Uint8Array
      ciphertextCrc32c: { value: number }
      additionalAuthenticatedDataCrc32c: { value: number }
    },
    callOptions?: { timeout?: number },
  ): Promise<
    [
      {
        plaintext?: Uint8Array | string | null
        plaintextCrc32c?: Crc32cWrapper
      },
    ]
  >
  close(): Promise<void>
}

function toBuffer(value: Uint8Array | string | null | undefined): Buffer {
  if (!value) return Buffer.alloc(0)
  if (Buffer.isBuffer(value)) return value
  if (value instanceof Uint8Array) return Buffer.from(value)
  return Buffer.from(value, 'base64')
}

function isParentAllowed(parentCryptoKey: string, versionName: string, settings: GcpKmsDriverSettings): boolean {
  if (parentCryptoKey === settings.cryptoKeyName) return true
  for (const allowed of settings.allowedHistoricalCryptoKeys) {
    if (allowed === parentCryptoKey || allowed === versionName) return true
  }
  return false
}

export function createGcpKmsEnvelopeAdapter(
  settings: GcpKmsDriverSettings,
  options: {
    client?: GcpKmsClientLike
    env?: Record<string, string | undefined>
  } = {},
): EnterpriseEnvelopeAdapter {
  requireEnterpriseKmsEnabled(options.env)

  let validatedApiEndpoint: string | undefined
  if (settings.apiEndpoint !== undefined) {
    const normalizedEndpoint = parseAllowedGcpApiEndpoint(settings.apiEndpoint, {
      allowInsecureLocalEndpoint: settings.allowInsecureLocalEndpoint === true,
    })
    if (!normalizedEndpoint) {
      throw new EnterpriseKmsError(
        'kek_not_allowed',
        '[internal] Google Cloud KMS apiEndpoint is outside the allowed Google Cloud KMS endpoints.',
      )
    }
    validatedApiEndpoint = normalizedEndpoint
  }

  const client: GcpKmsClientLike = options.client ?? (new KeyManagementServiceClient({
    ...(validatedApiEndpoint ? { apiEndpoint: validatedApiEndpoint } : {}),
  }) as unknown as GcpKmsClientLike)

  const allowedKekRefs = [
    settings.cryptoKeyName,
    ...(settings.explicitKeyVersionName ? [settings.explicitKeyVersionName] : []),
    ...settings.allowedHistoricalCryptoKeys,
  ]

  return {
    driverId: GCP_KMS_DRIVER_ID,
    profileId: settings.profileId,
    settingsRevision: settings.settingsRevision,
    deploymentNamespace: settings.deploymentNamespace,
    kekIdentity: settings.encryptResourceName,
    allowedKekRefs: [...new Set(allowedKekRefs)],

    isKekRefAllowed(kekRef: string): boolean {
      const parsed = parseGcpCryptoKeyVersionName(kekRef)
      return Boolean(parsed && isParentAllowed(parsed.parentCryptoKey, kekRef, settings))
    },

    async wrap({ dekBytes, context, deadlineMs }) {
      assertValidDekBytes(dekBytes)
      const plaintextCrc = crc32c(dekBytes)
      const aadCrc = crc32c(context.aadBytes)
      const contextVersion = parseGcpCryptoKeyVersionName(context.kekIdentity)
      const encryptName = contextVersion && contextVersion.parentCryptoKey === settings.cryptoKeyName
        ? context.kekIdentity
        : settings.encryptResourceName
      try {
        const [response] = await client.encrypt(
          {
            name: encryptName,
            plaintext: dekBytes,
            additionalAuthenticatedData: context.aadBytes,
            plaintextCrc32c: { value: plaintextCrc },
            additionalAuthenticatedDataCrc32c: { value: aadCrc },
          },
          { timeout: Math.min(deadlineMs, settings.requestTimeoutMs) },
        )
        const versionName = response.name?.trim() ?? ''
        const parsedVersion = parseGcpCryptoKeyVersionName(versionName)
        if (!parsedVersion || parsedVersion.parentCryptoKey !== settings.cryptoKeyName) {
          throw new EnterpriseKmsError(
            'kek_not_allowed',
            '[internal] Google Cloud KMS Encrypt returned a CryptoKeyVersion outside the configured CryptoKey.',
          )
        }
        if (settings.explicitKeyVersionName && versionName !== settings.explicitKeyVersionName) {
          throw new EnterpriseKmsError(
            'kek_not_allowed',
            '[internal] Google Cloud KMS Encrypt returned a different version than the configured explicitKeyVersion.',
          )
        }
        if (response.verifiedPlaintextCrc32c !== true || response.verifiedAdditionalAuthenticatedDataCrc32c !== true) {
          throw new EnterpriseKmsError(
            'wrap_failed',
            '[internal] Google Cloud KMS Encrypt did not verify request CRC32C integrity checks.',
          )
        }
        const ciphertext = toBuffer(response.ciphertext)
        const responseCrc = readCrc32c(response.ciphertextCrc32c)
        if (ciphertext.length === 0 || responseCrc === null || responseCrc !== crc32c(ciphertext)) {
          throw new EnterpriseKmsError(
            'wrap_failed',
            '[internal] Google Cloud KMS Encrypt response ciphertext failed CRC32C verification.',
          )
        }
        return {
          wrappedBlob: ciphertext,
          kekRef: versionName,
          wrapFormat: GCP_KMS_WRAP_FORMAT,
        }
      } catch (error) {
        if (error instanceof EnterpriseKmsError) throw error
        throw new EnterpriseKmsError('wrap_failed', '[internal] Google Cloud KMS Encrypt failed.', { cause: error })
      }
    },

    async unwrap({ wrappedBlob, kekRef, wrapFormat, context, deadlineMs }) {
      if (wrapFormat !== GCP_KMS_WRAP_FORMAT) {
        throw new EnterpriseKmsError('envelope_corrupted', '[internal] Unsupported Google Cloud KMS wrap format.')
      }
      const parsedVersion = parseGcpCryptoKeyVersionName(kekRef)
      if (!parsedVersion) {
        throw new EnterpriseKmsError(
          'kek_not_allowed',
          '[internal] Stored Google Cloud KMS kekRef is not a canonical CryptoKeyVersion resource.',
        )
      }
      if (!isParentAllowed(parsedVersion.parentCryptoKey, parsedVersion.versionName, settings)) {
        throw new EnterpriseKmsError(
          'kek_not_allowed',
          '[internal] Google Cloud KMS Decrypt refused a CryptoKeyVersion outside the configured allowlist.',
        )
      }
      const ciphertextCrc = crc32c(wrappedBlob)
      const aadCrc = crc32c(context.aadBytes)
      try {
        // Google Cloud KMS symmetric decrypt is called on the parent CryptoKey resource; the opaque
        // ciphertext selects the exact historical CryptoKeyVersion.
        const [response] = await client.decrypt(
          {
            name: parsedVersion.parentCryptoKey,
            ciphertext: wrappedBlob,
            additionalAuthenticatedData: context.aadBytes,
            ciphertextCrc32c: { value: ciphertextCrc },
            additionalAuthenticatedDataCrc32c: { value: aadCrc },
          },
          { timeout: Math.min(deadlineMs, settings.requestTimeoutMs) },
        )
        const plaintext = toBuffer(response.plaintext)
        const responseCrc = readCrc32c(response.plaintextCrc32c)
        if (responseCrc === null || responseCrc !== crc32c(plaintext)) {
          throw new EnterpriseKmsError(
            'unwrap_failed',
            '[internal] Google Cloud KMS Decrypt response plaintext failed CRC32C verification.',
          )
        }
        assertValidDekBytes(plaintext)
        return plaintext
      } catch (error) {
        if (error instanceof EnterpriseKmsError) throw error
        throw new EnterpriseKmsError('unwrap_failed', '[internal] Google Cloud KMS Decrypt failed.', { cause: error })
      }
    },

    async probe({ deadlineMs }) {
      const sample = crypto.randomBytes(DEK_BYTE_LENGTH)
      const probeAad = Buffer.from(
        JSON.stringify({ v: 1, probe: true, ns: settings.deploymentNamespace, key: settings.cryptoKeyName }),
        'utf8',
      )
      try {
        const [encrypted] = await client.encrypt(
          {
            name: settings.encryptResourceName,
            plaintext: sample,
            additionalAuthenticatedData: probeAad,
            plaintextCrc32c: { value: crc32c(sample) },
            additionalAuthenticatedDataCrc32c: { value: crc32c(probeAad) },
          },
          { timeout: Math.min(deadlineMs, settings.requestTimeoutMs) },
        )
        const ciphertext = toBuffer(encrypted.ciphertext)
        if (
          encrypted.verifiedPlaintextCrc32c !== true
          || encrypted.verifiedAdditionalAuthenticatedDataCrc32c !== true
          || readCrc32c(encrypted.ciphertextCrc32c) !== crc32c(ciphertext)
        ) {
          throw new EnterpriseKmsError('unavailable', '[internal] Google Cloud KMS probe encrypt CRC32C failed.')
        }
        const [decrypted] = await client.decrypt(
          {
            name: settings.cryptoKeyName,
            ciphertext,
            additionalAuthenticatedData: probeAad,
            ciphertextCrc32c: { value: crc32c(ciphertext) },
            additionalAuthenticatedDataCrc32c: { value: crc32c(probeAad) },
          },
          { timeout: Math.min(deadlineMs, settings.requestTimeoutMs) },
        )
        const roundTripped = toBuffer(decrypted.plaintext)
        if (
          readCrc32c(decrypted.plaintextCrc32c) !== crc32c(roundTripped)
          || !crypto.timingSafeEqual(roundTripped, sample)
        ) {
          throw new EnterpriseKmsError('unavailable', '[internal] Google Cloud KMS probe decrypt verification failed.')
        }
      } catch (error) {
        if (error instanceof EnterpriseKmsError) throw error
        throw new EnterpriseKmsError('unavailable', '[internal] Google Cloud KMS readiness probe failed.', {
          cause: error,
        })
      }
    },

    async close() {
      await client.close()
    },
  }
}

export const kmsDriver = defineEnterpriseEnvelopeKmsDriver<GcpKmsDriverSettings>({
  id: GCP_KMS_DRIVER_ID,
  settingsSchema: gcpKmsDriverSettingsSchema,
  createAdapter: (settings) => createGcpKmsEnvelopeAdapter(settings),
  allowAutoRegisterScope: (settings) => settings.allowAutoRegisterScope,
})
