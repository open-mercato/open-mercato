import crypto from 'node:crypto'
import { DecryptCommand, EncryptCommand, KMSClient, type KMSClientConfig } from '@aws-sdk/client-kms'
import { z } from 'zod'
import {
  DEK_BYTE_LENGTH,
  EnterpriseKmsError,
  assertValidDekBytes,
  defineEnterpriseEnvelopeKmsDriver,
  requireEnterpriseKmsEnabled,
  type EnterpriseEnvelopeAdapter,
} from '@open-mercato/enterprise/modules/encryption_keys/lib/index'

export const AWS_KMS_DRIVER_ID = 'open-mercato/aws-kms'
export const AWS_KMS_WRAP_FORMAT = 'aws-kms-v1' as const

const CANONICAL_AWS_KMS_KEY_ARN =
  /^arn:(aws|aws-cn|aws-us-gov):kms:([a-z]{2}(?:-[a-z]+)+-\d):(\d{12}):key\/([A-Za-z0-9-]+)$/
const IDENTIFIER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

export type ParsedAwsKeyArn = {
  arn: string
  partition: string
  region: string
  accountId: string
  keyId: string
}

export function parseCanonicalAwsKeyArn(arn: string): ParsedAwsKeyArn | null {
  const match = CANONICAL_AWS_KMS_KEY_ARN.exec(arn.trim())
  if (!match) return null
  return {
    arn: match[0],
    partition: match[1],
    region: match[2],
    accountId: match[3],
    keyId: match[4],
  }
}

function isAllowedEndpoint(value: string): boolean {
  try {
    const parsed = new URL(value)
    if (parsed.protocol === 'https:') return Boolean(parsed.hostname)
    if (parsed.protocol === 'http:') {
      const host = parsed.hostname.toLowerCase()
      return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]'
    }
    return false
  } catch {
    return false
  }
}

function parseIntSetting(fallback: number, min: number, max: number) {
  return z.preprocess((value) => {
    if (value === undefined || value === null || value === '') return fallback
    if (typeof value === 'string' && /^\d+$/.test(value.trim())) return Number.parseInt(value.trim(), 10)
    return value
  }, z.number().int().min(min).max(max))
}

const rawAwsSettingsSchema = z
  .object({
    keyArn: z.string().trim().min(1),
    region: z.string().trim().min(1).optional(),
    deploymentNamespace: z.string().trim().regex(IDENTIFIER_PATTERN),
    profileId: z.string().trim().regex(IDENTIFIER_PATTERN).optional(),
    settingsRevision: z.string().trim().min(1).max(64).optional(),
    allowedHistoricalKeyArns: z.array(z.string().trim().min(1)).max(64).optional(),
    endpoint: z.string().trim().min(1).optional(),
    maxAttempts: parseIntSetting(3, 1, 5),
    requestTimeoutMs: parseIntSetting(5_000, 500, 60_000),
    allowAutoRegisterScope: z.boolean().optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    const primary = parseCanonicalAwsKeyArn(data.keyArn)
    if (!primary) {
      ctx.addIssue({ code: 'custom', path: ['keyArn'], message: 'canonical_key_arn_required' })
      return
    }
    if (data.region && data.region !== primary.region) {
      ctx.addIssue({ code: 'custom', path: ['region'], message: 'region_mismatch' })
    }
    if (data.endpoint && !isAllowedEndpoint(data.endpoint)) {
      ctx.addIssue({ code: 'custom', path: ['endpoint'], message: 'invalid_endpoint' })
    }
    for (let i = 0; i < (data.allowedHistoricalKeyArns?.length ?? 0); i += 1) {
      const candidate = parseCanonicalAwsKeyArn(data.allowedHistoricalKeyArns![i])
      if (!candidate || candidate.partition !== primary.partition || candidate.region !== primary.region) {
        ctx.addIssue({
          code: 'custom',
          path: ['allowedHistoricalKeyArns', i],
          message: 'invalid_historical_key_arn',
        })
      }
    }
  })

export type AwsKmsDriverSettings = {
  keyArn: string
  region: string
  partition: string
  deploymentNamespace: string
  profileId: string
  settingsRevision: string
  allowedHistoricalKeyArns: string[]
  endpoint?: string
  maxAttempts: number
  requestTimeoutMs: number
  allowAutoRegisterScope: boolean
}

export const awsKmsDriverSettingsSchema = {
  safeParse(input: unknown) {
    const parsed = rawAwsSettingsSchema.safeParse(input)
    if (!parsed.success) return parsed
    const primary = parseCanonicalAwsKeyArn(parsed.data.keyArn)!
    const normalized: AwsKmsDriverSettings = {
      keyArn: primary.arn,
      region: parsed.data.region ?? primary.region,
      partition: primary.partition,
      deploymentNamespace: parsed.data.deploymentNamespace,
      profileId: parsed.data.profileId ?? 'aws-kms',
      settingsRevision: parsed.data.settingsRevision ?? 'v1',
      allowedHistoricalKeyArns: [...new Set(parsed.data.allowedHistoricalKeyArns ?? [])],
      ...(parsed.data.endpoint ? { endpoint: parsed.data.endpoint } : {}),
      maxAttempts: parsed.data.maxAttempts,
      requestTimeoutMs: parsed.data.requestTimeoutMs,
      allowAutoRegisterScope: parsed.data.allowAutoRegisterScope === true,
    }
    return { success: true as const, data: normalized }
  },
}

export type AwsKmsClientLike = Pick<KMSClient, 'send' | 'destroy'>

export function createAwsKmsEnvelopeAdapter(
  settings: AwsKmsDriverSettings,
  options: {
    client?: AwsKmsClientLike
    clientConfig?: Partial<KMSClientConfig>
    env?: Record<string, string | undefined>
  } = {},
): EnterpriseEnvelopeAdapter {
  requireEnterpriseKmsEnabled(options.env)

  const allowedSet = new Set<string>([settings.keyArn, ...settings.allowedHistoricalKeyArns])
  const withTimeoutSignal = (signal: AbortSignal | undefined, deadlineMs?: number): AbortSignal => {
    const effectiveMs = Math.max(1, Math.min(deadlineMs ?? settings.requestTimeoutMs, settings.requestTimeoutMs))
    const timeoutSignal = AbortSignal.timeout(effectiveMs)
    return signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal
  }
  const client: AwsKmsClientLike = options.client ?? new KMSClient({
    region: settings.region,
    maxAttempts: settings.maxAttempts,
    ...(settings.endpoint ? { endpoint: settings.endpoint } : {}),
    ...options.clientConfig,
  })

  return {
    driverId: AWS_KMS_DRIVER_ID,
    profileId: settings.profileId,
    settingsRevision: settings.settingsRevision,
    deploymentNamespace: settings.deploymentNamespace,
    kekIdentity: settings.keyArn,
    allowedKekRefs: [...allowedSet],

    async wrap({ dekBytes, context, signal, deadlineMs }) {
      assertValidDekBytes(dekBytes)
      try {
        const response = await client.send(
          new EncryptCommand({
            KeyId: settings.keyArn,
            Plaintext: dekBytes,
            EncryptionContext: { ...context.awsEncryptionContext },
          }),
          { abortSignal: withTimeoutSignal(signal, deadlineMs) },
        )
        const returnedKeyId = response.KeyId?.trim() ?? ''
        const ciphertext = response.CiphertextBlob
        if (!ciphertext || ciphertext.byteLength === 0) {
          throw new EnterpriseKmsError('wrap_failed', '[internal] AWS KMS Encrypt returned an empty ciphertext blob.')
        }
        if (returnedKeyId !== settings.keyArn) {
          throw new EnterpriseKmsError(
            'kek_not_allowed',
            '[internal] AWS KMS Encrypt returned a KeyId that does not match the configured canonical key ARN.',
          )
        }
        return {
          wrappedBlob: Buffer.from(ciphertext),
          kekRef: returnedKeyId,
          wrapFormat: AWS_KMS_WRAP_FORMAT,
        }
      } catch (error) {
        if (error instanceof EnterpriseKmsError) throw error
        throw new EnterpriseKmsError('wrap_failed', '[internal] AWS KMS Encrypt failed.', { cause: error })
      }
    },

    async unwrap({ wrappedBlob, kekRef, wrapFormat, context, signal, deadlineMs }) {
      if (wrapFormat !== AWS_KMS_WRAP_FORMAT) {
        throw new EnterpriseKmsError('envelope_corrupted', '[internal] Unsupported AWS KMS envelope wrap format.')
      }
      if (!allowedSet.has(kekRef)) {
        throw new EnterpriseKmsError(
          'kek_not_allowed',
          '[internal] AWS KMS Decrypt refused a key ARN outside the configured allowlist.',
        )
      }
      try {
        const response = await client.send(
          new DecryptCommand({
            KeyId: kekRef,
            CiphertextBlob: wrappedBlob,
            EncryptionContext: { ...context.awsEncryptionContext },
          }),
          { abortSignal: withTimeoutSignal(signal, deadlineMs) },
        )
        const returnedKeyId = response.KeyId?.trim() ?? ''
        if (returnedKeyId !== kekRef) {
          throw new EnterpriseKmsError(
            'kek_not_allowed',
            '[internal] AWS KMS Decrypt response KeyId did not match the expected historical key ARN.',
          )
        }
        if (!response.Plaintext) {
          throw new EnterpriseKmsError('unwrap_failed', '[internal] AWS KMS Decrypt returned empty plaintext.')
        }
        const plaintext = Buffer.from(response.Plaintext)
        assertValidDekBytes(plaintext)
        return plaintext
      } catch (error) {
        if (error instanceof EnterpriseKmsError) throw error
        throw new EnterpriseKmsError('unwrap_failed', '[internal] AWS KMS Decrypt failed.', { cause: error })
      }
    },

    async probe({ signal, deadlineMs }) {
      const sample = crypto.randomBytes(DEK_BYTE_LENGTH)
      const probeContext = {
        om_kms_probe: '1',
        om_kms_ns: settings.deploymentNamespace,
      }
      try {
        const encrypted = await client.send(
          new EncryptCommand({
            KeyId: settings.keyArn,
            Plaintext: sample,
            EncryptionContext: probeContext,
          }),
          { abortSignal: withTimeoutSignal(signal, deadlineMs) },
        )
        if (!encrypted.CiphertextBlob || encrypted.KeyId !== settings.keyArn) {
          throw new EnterpriseKmsError('unavailable', '[internal] AWS KMS probe encrypt verification failed.')
        }
        const decrypted = await client.send(
          new DecryptCommand({
            KeyId: settings.keyArn,
            CiphertextBlob: encrypted.CiphertextBlob,
            EncryptionContext: probeContext,
          }),
          { abortSignal: withTimeoutSignal(signal, deadlineMs) },
        )
        if (!decrypted.Plaintext || !crypto.timingSafeEqual(Buffer.from(decrypted.Plaintext), sample)) {
          throw new EnterpriseKmsError('unavailable', '[internal] AWS KMS probe decrypt verification failed.')
        }
      } catch (error) {
        if (error instanceof EnterpriseKmsError) throw error
        throw new EnterpriseKmsError('unavailable', '[internal] AWS KMS readiness probe failed.', { cause: error })
      }
    },

    close() {
      client.destroy()
    },
  }
}

export const kmsDriver = defineEnterpriseEnvelopeKmsDriver<AwsKmsDriverSettings>({
  id: AWS_KMS_DRIVER_ID,
  settingsSchema: awsKmsDriverSettingsSchema,
  createAdapter: (settings) => createAwsKmsEnvelopeAdapter(settings),
  allowAutoRegisterScope: (settings) => settings.allowAutoRegisterScope,
})
