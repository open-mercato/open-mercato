import crypto from 'node:crypto'
import http from 'node:http'
import {
  buildCanonicalEnvelopeContext,
} from '@open-mercato/enterprise/modules/encryption_keys/lib/index'
import {
  AWS_KMS_DRIVER_ID,
  AWS_KMS_WRAP_FORMAT,
  awsKmsDriverSettingsSchema,
  createAwsKmsEnvelopeAdapter,
  kmsDriver,
  parseCanonicalAwsKeyArn,
} from '../index'

const PRIMARY_ARN = 'arn:aws:kms:eu-central-1:111122223333:key/11111111-2222-3333-4444-555555555555'
const HISTORICAL_ARN = 'arn:aws:kms:eu-central-1:111122223333:key/99999999-8888-7777-6666-555555555555'
const FOREIGN_ARN = 'arn:aws:kms:eu-central-1:111122223333:key/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'

/** Real AWS KMS JSON-RPC 1.1 wire server implementing TrentService.Encrypt & TrentService.Decrypt. */
function createLocalAwsKmsServer() {
  const keys = new Map<string, Buffer>([
    [PRIMARY_ARN, crypto.randomBytes(32)],
    [HISTORICAL_ARN, crypto.randomBytes(32)],
  ])
  const state = { failNext: false, calls: [] as string[] }

  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    const target = String(req.headers['x-amz-target'] ?? '')
    state.calls.push(target)

    const send = (status: number, body: Record<string, unknown>) => {
      res.writeHead(status, { 'Content-Type': 'application/x-amz-json-1.1' })
      res.end(JSON.stringify(body))
    }

    if (state.failNext) {
      state.failNext = false
      return send(400, { __type: 'AccessDeniedException', message: 'KMS key disabled or access denied' })
    }

    const payload = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
      KeyId?: string
      Plaintext?: string
      CiphertextBlob?: string
      EncryptionContext?: Record<string, string>
    }

    const ctxCanonical = JSON.stringify(
      Object.entries(payload.EncryptionContext ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    )

    if (target === 'TrentService.Encrypt') {
      const keyArn = payload.KeyId ?? ''
      const kek = keys.get(keyArn)
      if (!kek) return send(400, { __type: 'NotFoundException', message: 'Key not found' })
      const plaintext = Buffer.from(payload.Plaintext ?? '', 'base64')
      const iv = crypto.randomBytes(12)
      const cipher = crypto.createCipheriv('aes-256-gcm', kek, iv)
      cipher.setAAD(Buffer.from(`${keyArn}:${ctxCanonical}`, 'utf8'))
      const enc = Buffer.concat([cipher.update(plaintext), cipher.final()])
      const tag = cipher.getAuthTag()
      const blob = Buffer.concat([iv, tag, enc]).toString('base64')
      return send(200, { KeyId: keyArn, CiphertextBlob: blob, EncryptionAlgorithm: 'SYMMETRIC_DEFAULT' })
    }

    if (target === 'TrentService.Decrypt') {
      const keyArn = payload.KeyId ?? ''
      const kek = keys.get(keyArn)
      if (!kek) return send(400, { __type: 'NotFoundException', message: 'Key not found' })
      const packed = Buffer.from(payload.CiphertextBlob ?? '', 'base64')
      const iv = packed.subarray(0, 12)
      const tag = packed.subarray(12, 28)
      const enc = packed.subarray(28)
      try {
        const decipher = crypto.createDecipheriv('aes-256-gcm', kek, iv)
        decipher.setAAD(Buffer.from(`${keyArn}:${ctxCanonical}`, 'utf8'))
        decipher.setAuthTag(tag)
        const dec = Buffer.concat([decipher.update(enc), decipher.final()])
        return send(200, { KeyId: keyArn, Plaintext: dec.toString('base64'), EncryptionAlgorithm: 'SYMMETRIC_DEFAULT' })
      } catch {
        return send(400, { __type: 'InvalidCiphertextException', message: 'EncryptionContext mismatch' })
      }
    }

    return send(400, { __type: 'UnknownOperationException', message: target })
  })

  return { server, keys, state }
}

describe('@open-mercato/enterprise-kms-driver-aws', () => {
  let server: http.Server
  let endpoint: string
  let state: ReturnType<typeof createLocalAwsKmsServer>['state']

  beforeEach(async () => {
    process.env.OM_ENABLE_ENTERPRISE_MODULES = 'true'
    const fake = createLocalAwsKmsServer()
    server = fake.server
    state = fake.state
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const addr = server.address() as { port: number }
    endpoint = `http://127.0.0.1:${addr.port}`
  })

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })

  it('validates canonical key ARN, rejects aliases and region mismatches', () => {
    expect(parseCanonicalAwsKeyArn(PRIMARY_ARN)?.region).toBe('eu-central-1')
    expect(parseCanonicalAwsKeyArn('arn:aws:kms:eu-central-1:111122223333:alias/my-key')).toBeNull()

    const aliasRes = awsKmsDriverSettingsSchema.safeParse({
      keyArn: 'arn:aws:kms:eu-central-1:111122223333:alias/my-key',
      deploymentNamespace: 'prod',
    })
    expect(aliasRes.success).toBe(false)

    const regionMismatch = awsKmsDriverSettingsSchema.safeParse({
      keyArn: PRIMARY_ARN,
      region: 'us-east-1',
      deploymentNamespace: 'prod',
    })
    expect(regionMismatch.success).toBe(false)

    const valid = awsKmsDriverSettingsSchema.safeParse({
      keyArn: PRIMARY_ARN,
      deploymentNamespace: 'prod-eu',
      allowedHistoricalKeyArns: [HISTORICAL_ARN],
    })
    expect(valid.success).toBe(true)
    if (valid.success) {
      expect(valid.data.region).toBe('eu-central-1')
      expect(kmsDriver.id).toBe(AWS_KMS_DRIVER_ID)
      expect(kmsDriver.edition).toBe('enterprise')
    }
  })

  it('executes real AWS SDK v3 Encrypt/Decrypt wire protocol with opaque EncryptionContext, historical allowlist, and probe', async () => {
    const parsed = awsKmsDriverSettingsSchema.safeParse({
      keyArn: PRIMARY_ARN,
      deploymentNamespace: 'prod-eu',
      allowedHistoricalKeyArns: [HISTORICAL_ARN],
      endpoint,
      maxAttempts: 1,
    })
    expect(parsed.success).toBe(true)
    if (!parsed.success) return

    const adapter = createAwsKmsEnvelopeAdapter(parsed.data, {
      clientConfig: {
        credentials: { accessKeyId: 'test-access-key', secretAccessKey: 'test-secret-key' },
      },
    })

    // Disposable probe exercises both Encrypt and Decrypt
    await expect(adapter.probe({ signal: new AbortController().signal, deadlineMs: 3_000 })).resolves.toBeUndefined()
    expect(state.calls).toEqual(['TrentService.Encrypt', 'TrentService.Decrypt'])

    const ctxA = buildCanonicalEnvelopeContext({
      deploymentNamespace: 'prod-eu',
      scopeKind: 'tenant',
      logicalKeyId: 'tenant-a',
      generation: 1,
      driverId: AWS_KMS_DRIVER_ID,
      kekIdentity: PRIMARY_ARN,
    })
    const ctxB = buildCanonicalEnvelopeContext({
      deploymentNamespace: 'prod-eu',
      scopeKind: 'tenant',
      logicalKeyId: 'tenant-b',
      generation: 1,
      driverId: AWS_KMS_DRIVER_ID,
      kekIdentity: PRIMARY_ARN,
    })

    const dek = crypto.randomBytes(32)
    const wrapped = await adapter.wrap({
      dekBytes: dek,
      context: ctxA,
      signal: new AbortController().signal,
      deadlineMs: 3_000,
    })
    expect(wrapped.kekRef).toBe(PRIMARY_ARN)
    expect(wrapped.wrapFormat).toBe(AWS_KMS_WRAP_FORMAT)

    const unwrapped = await adapter.unwrap({
      wrappedBlob: wrapped.wrappedBlob,
      kekRef: wrapped.kekRef,
      wrapFormat: wrapped.wrapFormat,
      context: ctxA,
      signal: new AbortController().signal,
      deadlineMs: 3_000,
    })
    expect(unwrapped.equals(dek)).toBe(true)

    // Wrong scope context fails AWS KMS EncryptionContext check
    await expect(
      adapter.unwrap({
        wrappedBlob: wrapped.wrappedBlob,
        kekRef: wrapped.kekRef,
        wrapFormat: wrapped.wrapFormat,
        context: ctxB,
        signal: new AbortController().signal,
        deadlineMs: 3_000,
      }),
    ).rejects.toMatchObject({ code: 'unwrap_failed' })

    // Foreign key ARN outside allowlist is rejected before touching AWS
    await expect(
      adapter.unwrap({
        wrappedBlob: wrapped.wrappedBlob,
        kekRef: FOREIGN_ARN,
        wrapFormat: wrapped.wrapFormat,
        context: ctxA,
        signal: new AbortController().signal,
        deadlineMs: 3_000,
      }),
    ).rejects.toMatchObject({ code: 'kek_not_allowed' })

    // Disabled/denied key error is sanitized
    state.failNext = true
    const err = await adapter
      .wrap({ dekBytes: dek, context: ctxA, signal: new AbortController().signal, deadlineMs: 3_000 })
      .catch((e: unknown) => e)
    expect(err).toMatchObject({ code: 'wrap_failed' })
    expect((err as Error).message).not.toContain('AccessDeniedException')

    adapter.close()
  })

  it('bounds every KMS call by requestTimeoutMs and the caller deadline while still honouring the caller abort signal', async () => {
    const parsed = awsKmsDriverSettingsSchema.safeParse({
      keyArn: PRIMARY_ARN,
      deploymentNamespace: 'prod-eu',
      requestTimeoutMs: 500,
    })
    expect(parsed.success).toBe(true)
    if (!parsed.success) return
    const seenSignals: AbortSignal[] = []
    const hangingClient = {
      send: (_command: unknown, options?: { abortSignal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          const signal = options?.abortSignal
          if (!signal) return reject(new Error('missing abort signal'))
          seenSignals.push(signal)
          signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        }),
      destroy: () => {},
    }
    const adapter = createAwsKmsEnvelopeAdapter(parsed.data, { client: hangingClient as never })
    const ctx = buildCanonicalEnvelopeContext({
      deploymentNamespace: 'prod-eu',
      scopeKind: 'tenant',
      logicalKeyId: crypto.randomUUID(),
      generation: 1,
      driverId: AWS_KMS_DRIVER_ID,
      kekIdentity: PRIMARY_ARN,
    })
    const dek = crypto.randomBytes(32)

    const settingsBound = Date.now()
    await expect(
      adapter.wrap({ dekBytes: dek, context: ctx, signal: new AbortController().signal, deadlineMs: 30_000 }),
    ).rejects.toMatchObject({ code: 'wrap_failed' })
    expect(Date.now() - settingsBound).toBeLessThan(5_000)

    const deadlineBound = Date.now()
    await expect(
      adapter.unwrap({ wrappedBlob: Buffer.from('blob'), kekRef: PRIMARY_ARN, wrapFormat: AWS_KMS_WRAP_FORMAT, context: ctx, signal: new AbortController().signal, deadlineMs: 20 }),
    ).rejects.toMatchObject({ code: 'unwrap_failed' })
    expect(Date.now() - deadlineBound).toBeLessThan(400)

    const caller = new AbortController()
    const pending = adapter.probe({ signal: caller.signal, deadlineMs: 30_000 })
    caller.abort()
    await expect(pending).rejects.toMatchObject({ code: 'unavailable' })
    expect(seenSignals).toHaveLength(3)
    expect(seenSignals.every((signal) => signal.aborted)).toBe(true)
    adapter.close()
  })

  it('refuses creation when Enterprise activation is absent', () => {
    process.env.OM_ENABLE_ENTERPRISE_MODULES = 'false'
    const parsed = awsKmsDriverSettingsSchema.safeParse({
      keyArn: PRIMARY_ARN,
      deploymentNamespace: 'prod-eu',
    })
    expect(parsed.success).toBe(true)
    if (!parsed.success) return
    expect(() => createAwsKmsEnvelopeAdapter(parsed.data)).toThrow(
      expect.objectContaining({ code: 'enterprise_required' }),
    )
  })
})
