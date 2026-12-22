import crypto from 'node:crypto'
import {
  ChainedTokenCredential,
  ManagedIdentityCredential,
  WorkloadIdentityCredential,
  type TokenCredential,
} from '@azure/identity'
import { CryptographyClient, type CryptographyClientOptions } from '@azure/keyvault-keys'
import { z } from 'zod'
import {
  DEK_BYTE_LENGTH,
  EnterpriseKmsError,
  assertValidDekBytes,
  buildCanonicalEnvelopeContext,
  defineEnterpriseEnvelopeKmsDriver,
  packContextBoundDekFrame,
  requireEnterpriseKmsEnabled,
  unpackContextBoundDekFrame,
  type EnterpriseEnvelopeAdapter,
} from '@open-mercato/enterprise/modules/encryption_keys/lib/index'

export const AZURE_KV_KMS_DRIVER_ID = 'open-mercato/azure-key-vault'
export const AZURE_KV_WRAP_FORMAT = 'azure-kv-rsa-oaep-256-v1' as const
export const AZURE_KV_WRAP_ALGORITHM = 'RSA-OAEP-256' as const

const VERSIONED_KEY_PATH_PATTERN = /^\/keys\/([A-Za-z0-9-]+)\/([A-Za-z0-9]{8,128})$/
const IDENTIFIER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase()
  return lower === 'localhost' || lower === '127.0.0.1' || lower === '::1' || lower === '[::1]'
}

export type ParsedAzureKeyUri = {
  uri: string
  origin: string
  keyName: string
  keyVersion: string
}

export function parseVersionedAzureKeyUri(
  value: string,
  options: { allowInsecureLocalEndpoint?: boolean } = {},
): ParsedAzureKeyUri | null {
  try {
    const parsed = new URL(value.trim())
    if (parsed.protocol !== 'https:') {
      if (!(options.allowInsecureLocalEndpoint && parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname))) {
        return null
      }
    }
    if (parsed.search || parsed.hash) return null
    const pathMatch = VERSIONED_KEY_PATH_PATTERN.exec(parsed.pathname)
    if (!pathMatch) return null
    return {
      uri: `${parsed.origin}/keys/${pathMatch[1]}/${pathMatch[2]}`,
      origin: parsed.origin,
      keyName: pathMatch[1],
      keyVersion: pathMatch[2],
    }
  } catch {
    return null
  }
}

function normalizeOrigin(value: string, allowInsecureLocalEndpoint: boolean): string | null {
  try {
    const parsed = new URL(value.trim())
    if (parsed.protocol !== 'https:') {
      if (!(allowInsecureLocalEndpoint && parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname))) {
        return null
      }
    }
    return parsed.origin
  } catch {
    return null
  }
}

function parseIntSetting(fallback: number, min: number, max: number) {
  return z.preprocess((value) => {
    if (value === undefined || value === null || value === '') return fallback
    if (typeof value === 'string' && /^\d+$/.test(value.trim())) return Number.parseInt(value.trim(), 10)
    return value
  }, z.number().int().min(min).max(max))
}

const rawAzureSettingsSchema = z
  .object({
    keyUri: z.string().trim().min(1),
    allowedVaultOrigins: z.array(z.string().trim().min(1)).min(1).max(16),
    allowedHistoricalKeyUris: z.array(z.string().trim().min(1)).max(64).optional(),
    deploymentNamespace: z.string().trim().regex(IDENTIFIER_PATTERN),
    profileId: z.string().trim().regex(IDENTIFIER_PATTERN).optional(),
    settingsRevision: z.string().trim().min(1).max(64).optional(),
    identityMode: z.enum(['chained', 'workload-identity', 'managed-identity']).optional(),
    managedIdentityClientId: z.string().trim().min(1).optional(),
    workloadIdentityClientId: z.string().trim().min(1).optional(),
    workloadIdentityTenantId: z.string().trim().min(1).optional(),
    workloadIdentityTokenFilePath: z.string().trim().min(1).optional(),
    requestTimeoutMs: parseIntSetting(5_000, 500, 60_000),
    maxRetries: parseIntSetting(2, 0, 5),
    allowAutoRegisterScope: z.boolean().optional(),
    allowInsecureLocalEndpoint: z.boolean().optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    const allowLocal = data.allowInsecureLocalEndpoint === true
    const allowedOrigins = new Set<string>()
    for (let i = 0; i < data.allowedVaultOrigins.length; i += 1) {
      const origin = normalizeOrigin(data.allowedVaultOrigins[i], allowLocal)
      if (!origin) {
        ctx.addIssue({ code: 'custom', path: ['allowedVaultOrigins', i], message: 'invalid_vault_origin' })
      } else {
        allowedOrigins.add(origin)
      }
    }
    const primary = parseVersionedAzureKeyUri(data.keyUri, { allowInsecureLocalEndpoint: allowLocal })
    if (!primary) {
      ctx.addIssue({ code: 'custom', path: ['keyUri'], message: 'versioned_key_uri_required' })
    } else if (!allowedOrigins.has(primary.origin)) {
      ctx.addIssue({ code: 'custom', path: ['keyUri'], message: 'vault_origin_not_allowlisted' })
    }
    for (let i = 0; i < (data.allowedHistoricalKeyUris?.length ?? 0); i += 1) {
      const parsed = parseVersionedAzureKeyUri(data.allowedHistoricalKeyUris![i], {
        allowInsecureLocalEndpoint: allowLocal,
      })
      if (!parsed || !allowedOrigins.has(parsed.origin)) {
        ctx.addIssue({
          code: 'custom',
          path: ['allowedHistoricalKeyUris', i],
          message: 'invalid_historical_key_uri',
        })
      }
    }
  })

export type AzureKeyVaultKmsDriverSettings = {
  keyUri: string
  allowedVaultOrigins: string[]
  allowedHistoricalKeyUris: string[]
  deploymentNamespace: string
  profileId: string
  settingsRevision: string
  identityMode: 'chained' | 'workload-identity' | 'managed-identity'
  managedIdentityClientId?: string
  workloadIdentityClientId?: string
  workloadIdentityTenantId?: string
  workloadIdentityTokenFilePath?: string
  requestTimeoutMs: number
  maxRetries: number
  allowAutoRegisterScope: boolean
  allowInsecureLocalEndpoint: boolean
}

export const azureKeyVaultKmsDriverSettingsSchema = {
  safeParse(input: unknown) {
    const parsed = rawAzureSettingsSchema.safeParse(input)
    if (!parsed.success) return parsed
    const allowLocal = parsed.data.allowInsecureLocalEndpoint === true
    const primary = parseVersionedAzureKeyUri(parsed.data.keyUri, { allowInsecureLocalEndpoint: allowLocal })!
    const origins = [
      ...new Set(
        parsed.data.allowedVaultOrigins
          .map((origin) => normalizeOrigin(origin, allowLocal))
          .filter((origin): origin is string => Boolean(origin)),
      ),
    ]
    const historical = [
      ...new Set(
        (parsed.data.allowedHistoricalKeyUris ?? [])
          .map((uri) => parseVersionedAzureKeyUri(uri, { allowInsecureLocalEndpoint: allowLocal })?.uri)
          .filter((uri): uri is string => Boolean(uri)),
      ),
    ]
    const normalized: AzureKeyVaultKmsDriverSettings = {
      keyUri: primary.uri,
      allowedVaultOrigins: origins,
      allowedHistoricalKeyUris: historical,
      deploymentNamespace: parsed.data.deploymentNamespace,
      profileId: parsed.data.profileId ?? 'azure-key-vault',
      settingsRevision: parsed.data.settingsRevision ?? 'v1',
      identityMode: parsed.data.identityMode ?? 'chained',
      ...(parsed.data.managedIdentityClientId ? { managedIdentityClientId: parsed.data.managedIdentityClientId } : {}),
      ...(parsed.data.workloadIdentityClientId ? { workloadIdentityClientId: parsed.data.workloadIdentityClientId } : {}),
      ...(parsed.data.workloadIdentityTenantId ? { workloadIdentityTenantId: parsed.data.workloadIdentityTenantId } : {}),
      ...(parsed.data.workloadIdentityTokenFilePath
        ? { workloadIdentityTokenFilePath: parsed.data.workloadIdentityTokenFilePath }
        : {}),
      requestTimeoutMs: parsed.data.requestTimeoutMs,
      maxRetries: parsed.data.maxRetries,
      allowAutoRegisterScope: parsed.data.allowAutoRegisterScope === true,
      allowInsecureLocalEndpoint: allowLocal,
    }
    return { success: true as const, data: normalized }
  },
}

export type AzureCryptoClientLike = {
  wrapKey(
    algorithm: string,
    key: Uint8Array,
    options?: { abortSignal?: AbortSignal },
  ): Promise<{ result: Uint8Array; keyID?: string; algorithm: string }>
  unwrapKey(
    algorithm: string,
    encryptedKey: Uint8Array,
    options?: { abortSignal?: AbortSignal },
  ): Promise<{ result: Uint8Array; keyID?: string; algorithm: string }>
}

function buildProductionCredential(settings: AzureKeyVaultKmsDriverSettings): TokenCredential {
  if (settings.identityMode === 'managed-identity') {
    return settings.managedIdentityClientId
      ? new ManagedIdentityCredential({ clientId: settings.managedIdentityClientId })
      : new ManagedIdentityCredential()
  }
  if (settings.identityMode === 'workload-identity') {
    return new WorkloadIdentityCredential({
      ...(settings.workloadIdentityClientId ? { clientId: settings.workloadIdentityClientId } : {}),
      ...(settings.workloadIdentityTenantId ? { tenantId: settings.workloadIdentityTenantId } : {}),
      ...(settings.workloadIdentityTokenFilePath ? { tokenFilePath: settings.workloadIdentityTokenFilePath } : {}),
    })
  }
  const workload = new WorkloadIdentityCredential({
    ...(settings.workloadIdentityClientId ? { clientId: settings.workloadIdentityClientId } : {}),
    ...(settings.workloadIdentityTenantId ? { tenantId: settings.workloadIdentityTenantId } : {}),
    ...(settings.workloadIdentityTokenFilePath ? { tokenFilePath: settings.workloadIdentityTokenFilePath } : {}),
  })
  const managed = settings.managedIdentityClientId
    ? new ManagedIdentityCredential({ clientId: settings.managedIdentityClientId })
    : new ManagedIdentityCredential()
  return new ChainedTokenCredential(workload, managed)
}

export function createAzureKeyVaultEnvelopeAdapter(
  settings: AzureKeyVaultKmsDriverSettings,
  options: {
    credential?: TokenCredential
    clientFactory?: (keyUri: string) => AzureCryptoClientLike
    clientOptions?: CryptographyClientOptions
    env?: Record<string, string | undefined>
  } = {},
): EnterpriseEnvelopeAdapter {
  requireEnterpriseKmsEnabled(options.env)

  const allowedOrigins = new Set(settings.allowedVaultOrigins)
  const allowedUris = new Set([settings.keyUri, ...settings.allowedHistoricalKeyUris])
  const credential = options.credential ?? buildProductionCredential(settings)
  const clients = new Map<string, AzureCryptoClientLike>()
  const withTimeoutSignal = (signal: AbortSignal | undefined, deadlineMs?: number): AbortSignal => {
    const effectiveMs = Math.max(1, Math.min(deadlineMs ?? settings.requestTimeoutMs, settings.requestTimeoutMs))
    const timeoutSignal = AbortSignal.timeout(effectiveMs)
    return signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal
  }

  const getClient = (keyUri: string): AzureCryptoClientLike => {
    const parsed = parseVersionedAzureKeyUri(keyUri, {
      allowInsecureLocalEndpoint: settings.allowInsecureLocalEndpoint,
    })
    if (!parsed || !allowedOrigins.has(parsed.origin) || !allowedUris.has(parsed.uri)) {
      throw new EnterpriseKmsError(
        'kek_not_allowed',
        '[internal] Azure Key Vault key URI is not versioned or is outside the allowlist.',
      )
    }
    let client = clients.get(parsed.uri)
    if (!client) {
      if (options.clientFactory) {
        client = options.clientFactory(parsed.uri)
      } else {
        const forceRemotePolicy = {
          name: 'omForceRemoteWrapPolicy',
          async sendRequest(
            request: { method: string; url: string; headers: { clone?: () => unknown } },
            next: (req: unknown) => Promise<unknown>,
          ) {
            // Prevent CryptographyClient from fetching the public JWK to perform local-only wrapKey;
            // returning synthetic 403 on GET /keys/<name>/<version> switches CryptographyClient cleanly
            // into its built-in remoteOnlyIdentifier mode so every wrapKey/unwrapKey hits Key Vault remotely.
            if (request.method === 'GET' && VERSIONED_KEY_PATH_PATTERN.test(new URL(request.url).pathname)) {
              return {
                request,
                status: 403,
                headers: request.headers,
                bodyAsText: '{"error":{"code":"Forbidden","message":"remote-only mode"}}',
              }
            }
            return next(request)
          },
        }
        const existingPolicies = options.clientOptions?.additionalPolicies ?? []
        const sdkOptions: CryptographyClientOptions = {
          retryOptions: { maxRetries: settings.maxRetries },
          ...(settings.allowInsecureLocalEndpoint ? { allowInsecureConnection: true } : {}),
          ...options.clientOptions,
          additionalPolicies: [
            ...existingPolicies,
            {
              policy: forceRemotePolicy as unknown as NonNullable<CryptographyClientOptions['additionalPolicies']>[number]['policy'],
              position: 'perCall',
            },
          ],
        }
        client = new CryptographyClient(parsed.uri, credential, sdkOptions) as unknown as AzureCryptoClientLike
      }
      clients.set(parsed.uri, client)
    }
    return client
  }

  const verifyResponseKeyId = (returnedKeyId: string | undefined, expectedUri: string): string => {
    const parsed = returnedKeyId
      ? parseVersionedAzureKeyUri(returnedKeyId, {
          allowInsecureLocalEndpoint: settings.allowInsecureLocalEndpoint,
        })
      : null
    if (!parsed || !allowedOrigins.has(parsed.origin) || parsed.uri !== expectedUri) {
      throw new EnterpriseKmsError(
        'kek_not_allowed',
        '[internal] Azure Key Vault response keyID did not match the expected versioned key URI.',
      )
    }
    return parsed.uri
  }

  return {
    driverId: AZURE_KV_KMS_DRIVER_ID,
    profileId: settings.profileId,
    settingsRevision: settings.settingsRevision,
    deploymentNamespace: settings.deploymentNamespace,
    kekIdentity: settings.keyUri,
    allowedKekRefs: [...allowedUris],

    async wrap({ dekBytes, context, signal, deadlineMs }) {
      assertValidDekBytes(dekBytes)
      // Bind scope/namespace/generation/KEK inside a fixed 72-byte frame because RSA-OAEP-256 has no native AAD.
      const frame = packContextBoundDekFrame(dekBytes, context)
      const client = getClient(settings.keyUri)
      try {
        const result = await client.wrapKey(AZURE_KV_WRAP_ALGORITHM, frame, { abortSignal: withTimeoutSignal(signal, deadlineMs) })
        const verifiedUri = verifyResponseKeyId(result.keyID, settings.keyUri)
        const wrappedBlob = Buffer.from(result.result)
        if (wrappedBlob.length === 0) {
          throw new EnterpriseKmsError('wrap_failed', '[internal] Azure Key Vault wrapKey returned empty bytes.')
        }
        return {
          wrappedBlob,
          kekRef: verifiedUri,
          wrapFormat: AZURE_KV_WRAP_FORMAT,
        }
      } catch (error) {
        if (error instanceof EnterpriseKmsError) throw error
        throw new EnterpriseKmsError('wrap_failed', '[internal] Azure Key Vault wrapKey failed.', { cause: error })
      }
    },

    async unwrap({ wrappedBlob, kekRef, wrapFormat, context, signal, deadlineMs }) {
      if (wrapFormat !== AZURE_KV_WRAP_FORMAT) {
        throw new EnterpriseKmsError('envelope_corrupted', '[internal] Unsupported Azure Key Vault wrap format.')
      }
      const client = getClient(kekRef)
      try {
        const result = await client.unwrapKey(AZURE_KV_WRAP_ALGORITHM, wrappedBlob, { abortSignal: withTimeoutSignal(signal, deadlineMs) })
        verifyResponseKeyId(result.keyID, kekRef)
        const unwrappedFrame = Buffer.from(result.result)
        return unpackContextBoundDekFrame(unwrappedFrame, context)
      } catch (error) {
        if (error instanceof EnterpriseKmsError) throw error
        throw new EnterpriseKmsError('unwrap_failed', '[internal] Azure Key Vault unwrapKey failed.', { cause: error })
      }
    },

    async probe({ signal, deadlineMs }) {
      const sample = crypto.randomBytes(DEK_BYTE_LENGTH)
      const probeContext = buildCanonicalEnvelopeContext({
        deploymentNamespace: settings.deploymentNamespace,
        scopeKind: 'system',
        logicalKeyId: 'system:__readiness_probe__',
        generation: 1,
        driverId: AZURE_KV_KMS_DRIVER_ID,
        kekIdentity: settings.keyUri,
      })
      const frame = packContextBoundDekFrame(sample, probeContext)
      const client = getClient(settings.keyUri)
      try {
        const wrapped = await client.wrapKey(AZURE_KV_WRAP_ALGORITHM, frame, { abortSignal: withTimeoutSignal(signal, deadlineMs) })
        verifyResponseKeyId(wrapped.keyID, settings.keyUri)
        const unwrapped = await client.unwrapKey(AZURE_KV_WRAP_ALGORITHM, wrapped.result, { abortSignal: withTimeoutSignal(signal, deadlineMs) })
        verifyResponseKeyId(unwrapped.keyID, settings.keyUri)
        const recovered = unpackContextBoundDekFrame(Buffer.from(unwrapped.result), probeContext)
        if (!crypto.timingSafeEqual(recovered, sample)) {
          throw new EnterpriseKmsError('unavailable', '[internal] Azure Key Vault probe round-trip verification failed.')
        }
      } catch (error) {
        if (error instanceof EnterpriseKmsError) throw error
        throw new EnterpriseKmsError('unavailable', '[internal] Azure Key Vault readiness probe failed.', {
          cause: error,
        })
      }
    },

    close() {
      clients.clear()
    },
  }
}

export const kmsDriver = defineEnterpriseEnvelopeKmsDriver<AzureKeyVaultKmsDriverSettings>({
  id: AZURE_KV_KMS_DRIVER_ID,
  settingsSchema: azureKeyVaultKmsDriverSettingsSchema,
  createAdapter: (settings) => createAzureKeyVaultEnvelopeAdapter(settings),
  allowAutoRegisterScope: (settings) => settings.allowAutoRegisterScope,
})
