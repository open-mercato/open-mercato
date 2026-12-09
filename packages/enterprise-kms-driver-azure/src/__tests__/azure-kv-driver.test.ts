import crypto from 'node:crypto'
import http from 'node:http'
import type { TokenCredential } from '@azure/identity'
import type { CryptographyClientOptions } from '@azure/keyvault-keys'
import { buildCanonicalEnvelopeContext } from '@open-mercato/enterprise/modules/encryption_keys/lib/index'
import {
  AZURE_KV_KMS_DRIVER_ID,
  AZURE_KV_WRAP_FORMAT,
  azureKeyVaultKmsDriverSettingsSchema,
  createAzureKeyVaultEnvelopeAdapter,
  kmsDriver,
  parseVersionedAzureKeyUri,
} from '../index'

const VAULT_ORIGIN = 'https://om-test-vault.vault.azure.net'
const KEY_URI_V1 = `${VAULT_ORIGIN}/keys/tenant-kek/v11111111`
const KEY_URI_V2 = `${VAULT_ORIGIN}/keys/tenant-kek/v22222222`

function base64UrlEncode(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

function base64UrlDecode(str: string): Buffer {
  const padded = str.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (str.length % 4)) % 4)
  return Buffer.from(padded, 'base64')
}

/** Real Azure Key Vault REST wire server with real 2048-bit RSA-OAEP-256 key pairs (v1 + v2). */
function createLocalAzureKeyVaultServer() {
  const keyV1 = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
  const keyV2 = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
  const versions = new Map<string, crypto.KeyPairKeyObjectResult>([
    ['v11111111', keyV1],
    ['v22222222', keyV2],
  ])
  const state = { calls: [] as string[], failNext: false }

  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    const parsedUrl = new URL(req.url || '/', 'http://127.0.0.1')
    const send = (status: number, body: Record<string, unknown>, extraHeaders: Record<string, string> = {}) => {
      res.writeHead(status, { 'Content-Type': 'application/json', ...extraHeaders })
      res.end(JSON.stringify(body))
    }

    // Real Azure Key Vault OAuth2 Bearer challenge handshake on unauthenticated request
    if (req.headers.authorization !== 'Bearer local-test-bearer-token') {
      return send(
        401,
        { error: { code: 'Unauthorized', message: 'AKV10000: Request is missing a Bearer or PoP token.' } },
        {
          'WWW-Authenticate':
            'Bearer authorization="https://login.microsoftonline.com/00000000-0000-0000-0000-000000000000", resource="https://vault.azure.net"',
        },
      )
    }

    if (state.failNext) {
      state.failNext = false
      return send(403, { error: { code: 'Forbidden', message: 'Key disabled or access denied' } })
    }

    const match = /^\/keys\/([A-Za-z0-9-]+)\/([A-Za-z0-9]+)\/(wrapkey|unwrapkey)$/.exec(parsedUrl.pathname)
    if (!match || req.method !== 'POST') {
      return send(404, { error: { code: 'KeyNotFound', message: 'Not found' } })
    }
    const [, keyName, version, op] = match
    state.calls.push(`${op}:${version}`)
    const pair = versions.get(version)
    if (!pair) return send(404, { error: { code: 'KeyNotFound', message: 'Version not found' } })

    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { alg?: string; value?: string }
    if (body.alg !== 'RSA-OAEP-256') {
      return send(400, { error: { code: 'BadParameter', message: 'Unsupported alg' } })
    }
    const input = base64UrlDecode(body.value ?? '')
    const kid = `${VAULT_ORIGIN}/keys/${keyName}/${version}`

    if (op === 'wrapkey') {
      const wrapped = crypto.publicEncrypt(
        { key: pair.publicKey, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
        input,
      )
      return send(200, { kid, value: base64UrlEncode(wrapped) })
    }

    try {
      const unwrapped = crypto.privateDecrypt(
        { key: pair.privateKey, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
        input,
      )
      return send(200, { kid, value: base64UrlEncode(unwrapped) })
    } catch {
      return send(400, { error: { code: 'BadParameter', message: 'RSA-OAEP-256 unwrap failed' } })
    }
  })

  return { server, state }
}

/** Routes HTTPS Key Vault requests from the real Azure SDK to our local test HTTP server. */
function createLoopbackForwardingHttpClient(localPort: number): NonNullable<CryptographyClientOptions['httpClient']> {
  return {
    async sendRequest(request) {
      const targetUrl = new URL(request.url)
      const forwardedUrl = `http://127.0.0.1:${localPort}${targetUrl.pathname}${targetUrl.search}`
      const headers: Record<string, string> = {}
      for (const [key, value] of request.headers) {
        headers[key] = value
      }
      const response = await fetch(forwardedUrl, {
        method: request.method,
        headers,
        body: typeof request.body === 'string' || Buffer.isBuffer(request.body) ? request.body : undefined,
        signal: request.abortSignal as AbortSignal | undefined,
      })
      const bodyAsText = await response.text()
      const map = new Map<string, string>()
      response.headers.forEach((value, key) => map.set(key.toLowerCase(), value))
      const responseHeaders = {
        get: (name: string) => map.get(name.toLowerCase()),
        set: (name: string, value: string | number | boolean) => { map.set(name.toLowerCase(), String(value)) },
        has: (name: string) => map.has(name.toLowerCase()),
        delete: (name: string) => { map.delete(name.toLowerCase()) },
        toJSON: () => Object.fromEntries(map.entries()),
        [Symbol.iterator]: () => map.entries(),
      }
      return {
        request,
        status: response.status,
        headers: responseHeaders as unknown as typeof request.headers,
        bodyAsText,
      }
    },
  }
}

const dummyCredential: TokenCredential = {
  async getToken() {
    return { token: 'local-test-bearer-token', expiresOnTimestamp: Date.now() + 3_600_000 }
  },
}

describe('@open-mercato/enterprise-kms-driver-azure', () => {
  let server: http.Server
  let localPort: number
  let state: ReturnType<typeof createLocalAzureKeyVaultServer>['state']

  beforeEach(async () => {
    process.env.OM_ENABLE_ENTERPRISE_MODULES = 'true'
    const fake = createLocalAzureKeyVaultServer()
    server = fake.server
    state = fake.state
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    localPort = (server.address() as { port: number }).port
  })

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })

  it('requires versioned key URIs and allowlisted HTTPS vault origins', () => {
    expect(parseVersionedAzureKeyUri('https://myvault.vault.azure.net/keys/kek')).toBeNull()
    expect(parseVersionedAzureKeyUri('https://myvault.vault.azure.net/keys/kek/12345678abcd')?.keyVersion).toBe(
      '12345678abcd',
    )

    const unallowlisted = azureKeyVaultKmsDriverSettingsSchema.safeParse({
      keyUri: 'https://evil.vault.azure.net/keys/kek/12345678abcd',
      allowedVaultOrigins: ['https://good.vault.azure.net'],
      deploymentNamespace: 'prod-eu',
    })
    expect(unallowlisted.success).toBe(false)

    const unversioned = azureKeyVaultKmsDriverSettingsSchema.safeParse({
      keyUri: 'https://good.vault.azure.net/keys/kek',
      allowedVaultOrigins: ['https://good.vault.azure.net'],
      deploymentNamespace: 'prod-eu',
    })
    expect(unversioned.success).toBe(false)

    expect(kmsDriver.id).toBe(AZURE_KV_KMS_DRIVER_ID)
    expect(kmsDriver.edition).toBe('enterprise')
  })

  it('executes real @azure/keyvault-keys remote RSA-OAEP-256 wrap/unwrap over HTTPS pipeline with 72-byte context frame and historical versions', async () => {
    const httpClient = createLoopbackForwardingHttpClient(localPort)
    const parsedV1 = azureKeyVaultKmsDriverSettingsSchema.safeParse({
      keyUri: KEY_URI_V1,
      allowedVaultOrigins: [VAULT_ORIGIN],
      deploymentNamespace: 'prod-eu',
      maxRetries: 0,
    })
    expect(parsedV1.success).toBe(true)
    if (!parsedV1.success) return

    const adapterV1 = createAzureKeyVaultEnvelopeAdapter(parsedV1.data, {
      credential: dummyCredential,
      clientOptions: { disableChallengeResourceVerification: true, httpClient },
    })

    // Disposable probe executes real remote wrapKey + unwrapKey (never local-only wrap!)
    await expect(adapterV1.probe({ signal: new AbortController().signal, deadlineMs: 5_000 })).resolves.toBeUndefined()
    expect(state.calls).toEqual(['wrapkey:v11111111', 'unwrapkey:v11111111'])

    const ctxA = buildCanonicalEnvelopeContext({
      deploymentNamespace: 'prod-eu',
      scopeKind: 'tenant',
      logicalKeyId: 'tenant-a',
      generation: 1,
      driverId: AZURE_KV_KMS_DRIVER_ID,
      kekIdentity: KEY_URI_V1,
    })
    const ctxB = buildCanonicalEnvelopeContext({
      deploymentNamespace: 'prod-eu',
      scopeKind: 'tenant',
      logicalKeyId: 'tenant-b',
      generation: 1,
      driverId: AZURE_KV_KMS_DRIVER_ID,
      kekIdentity: KEY_URI_V1,
    })

    const dek = crypto.randomBytes(32)
    const wrapped = await adapterV1.wrap({
      dekBytes: dek,
      context: ctxA,
      signal: new AbortController().signal,
      deadlineMs: 5_000,
    })
    expect(wrapped.kekRef).toBe(KEY_URI_V1)
    expect(wrapped.wrapFormat).toBe(AZURE_KV_WRAP_FORMAT)

    const unwrapped = await adapterV1.unwrap({
      wrappedBlob: wrapped.wrappedBlob,
      kekRef: wrapped.kekRef,
      wrapFormat: wrapped.wrapFormat,
      context: ctxA,
      signal: new AbortController().signal,
      deadlineMs: 5_000,
    })
    expect(unwrapped.equals(dek)).toBe(true)

    // Swapped envelope for tenant-b MUST be rejected by the 72-byte context-bound frame verification!
    await expect(
      adapterV1.unwrap({
        wrappedBlob: wrapped.wrappedBlob,
        kekRef: wrapped.kekRef,
        wrapFormat: wrapped.wrapFormat,
        context: ctxB,
        signal: new AbortController().signal,
        deadlineMs: 5_000,
      }),
    ).rejects.toMatchObject({ code: 'context_mismatch' })

    // Version rollover: v2 adapter with v1 in allowedHistoricalKeyUris unwraps historical v1 envelope!
    const parsedV2 = azureKeyVaultKmsDriverSettingsSchema.safeParse({
      keyUri: KEY_URI_V2,
      allowedVaultOrigins: [VAULT_ORIGIN],
      allowedHistoricalKeyUris: [KEY_URI_V1],
      deploymentNamespace: 'prod-eu',
      maxRetries: 0,
    })
    expect(parsedV2.success).toBe(true)
    if (!parsedV2.success) return

    const adapterV2 = createAzureKeyVaultEnvelopeAdapter(parsedV2.data, {
      credential: dummyCredential,
      clientOptions: { disableChallengeResourceVerification: true, httpClient },
    })
    const unwrappedHistorical = await adapterV2.unwrap({
      wrappedBlob: wrapped.wrappedBlob,
      kekRef: KEY_URI_V1,
      wrapFormat: AZURE_KV_WRAP_FORMAT,
      context: ctxA,
      signal: new AbortController().signal,
      deadlineMs: 5_000,
    })
    expect(unwrappedHistorical.equals(dek)).toBe(true)

    // Foreign URI outside allowlist is rejected before any network call
    await expect(
      adapterV2.unwrap({
        wrappedBlob: wrapped.wrappedBlob,
        kekRef: `${VAULT_ORIGIN}/keys/other/v99999999`,
        wrapFormat: AZURE_KV_WRAP_FORMAT,
        context: ctxA,
        signal: new AbortController().signal,
        deadlineMs: 5_000,
      }),
    ).rejects.toMatchObject({ code: 'kek_not_allowed' })

    // Disabled/denied key error is sanitized
    state.failNext = true
    const err = await adapterV2
      .wrap({ dekBytes: dek, context: ctxA, signal: new AbortController().signal, deadlineMs: 5_000 })
      .catch((e: unknown) => e)
    expect(err).toMatchObject({ code: 'wrap_failed' })
    expect((err as Error).message).not.toContain('Forbidden')

    adapterV1.close()
    adapterV2.close()
  })

  it('bounds wrapKey/unwrapKey by requestTimeoutMs and the caller deadline while still honouring the caller abort signal', async () => {
    const parsed = azureKeyVaultKmsDriverSettingsSchema.safeParse({
      keyUri: KEY_URI_V1,
      allowedVaultOrigins: [VAULT_ORIGIN],
      deploymentNamespace: 'prod-eu',
      requestTimeoutMs: 500,
    })
    expect(parsed.success).toBe(true)
    if (!parsed.success) return
    const seenSignals: AbortSignal[] = []
    const hang = (options?: { abortSignal?: AbortSignal }) =>
      new Promise<never>((_resolve, reject) => {
        const signal = options?.abortSignal
        if (!signal) return reject(new Error('missing abort signal'))
        seenSignals.push(signal)
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    const adapter = createAzureKeyVaultEnvelopeAdapter(parsed.data, {
      credential: dummyCredential,
      clientFactory: () => ({
        wrapKey: (_algorithm: string, _key: Uint8Array, options?: { abortSignal?: AbortSignal }) => hang(options),
        unwrapKey: (_algorithm: string, _key: Uint8Array, options?: { abortSignal?: AbortSignal }) => hang(options),
      }),
    })
    const ctx = buildCanonicalEnvelopeContext({
      deploymentNamespace: 'prod-eu',
      scopeKind: 'tenant',
      logicalKeyId: crypto.randomUUID(),
      generation: 1,
      driverId: AZURE_KV_KMS_DRIVER_ID,
      kekIdentity: KEY_URI_V1,
    })

    const settingsBound = Date.now()
    await expect(
      adapter.wrap({ dekBytes: crypto.randomBytes(32), context: ctx, signal: new AbortController().signal, deadlineMs: 30_000 }),
    ).rejects.toMatchObject({ code: 'wrap_failed' })
    expect(Date.now() - settingsBound).toBeLessThan(5_000)

    const deadlineBound = Date.now()
    await expect(
      adapter.unwrap({ wrappedBlob: Buffer.from('blob'), kekRef: KEY_URI_V1, wrapFormat: AZURE_KV_WRAP_FORMAT, context: ctx, signal: new AbortController().signal, deadlineMs: 20 }),
    ).rejects.toMatchObject({ code: 'unwrap_failed' })
    expect(Date.now() - deadlineBound).toBeLessThan(400)

    const caller = new AbortController()
    const pending = adapter.probe({ signal: caller.signal, deadlineMs: 30_000 })
    caller.abort()
    await expect(pending).rejects.toMatchObject({ code: 'unavailable' })
    expect(seenSignals).toHaveLength(3)
    expect(seenSignals.every((signal) => signal.aborted)).toBe(true)
    adapter.close?.()
  })
})
