import crypto from 'node:crypto'
import http from 'node:http'
import { KMSServiceException } from '@aws-sdk/client-kms'
import {
  EnterpriseKmsError,
  buildCanonicalEnvelopeContext,
} from '@open-mercato/enterprise/modules/encryption_keys/lib/index'
import {
  AWS_KMS_DRIVER_ID,
  awsKmsDriverSettingsSchema,
  createAwsKmsEnvelopeAdapter,
} from '../index'
import {
  assertAwsAccessDeniedError,
  assertNoSensitiveLeak,
  parseLiveSmokeMode,
  readonlyRecoveryFixtureSchema,
  redactErrorSummary,
} from '../../scripts/live-smoke-helpers'

const TEST_KEY_ARN = 'arn:aws:kms:eu-central-1:111122223333:key/11111111-2222-3333-4444-555555555555'

function createEnvelopeContext() {
  return buildCanonicalEnvelopeContext({
    deploymentNamespace: 'om-kms-live-qa',
    scopeKind: 'tenant',
    logicalKeyId: 'qa-denied-tenant',
    generation: 1,
    driverId: AWS_KMS_DRIVER_ID,
    kekIdentity: TEST_KEY_ARN,
  })
}

async function startKmsStubServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<{ server: http.Server; endpoint: string }> {
  const server = http.createServer(handler)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address() as { port: number }
  return { server, endpoint: `http://127.0.0.1:${addr.port}` }
}

describe('live-smoke helpers', () => {
  const originalEnterpriseFlag = process.env.OM_ENABLE_ENTERPRISE_MODULES

  beforeEach(() => {
    process.env.OM_ENABLE_ENTERPRISE_MODULES = 'true'
  })

  afterEach(() => {
    if (originalEnterpriseFlag === undefined) {
      delete process.env.OM_ENABLE_ENTERPRISE_MODULES
    } else {
      process.env.OM_ENABLE_ENTERPRISE_MODULES = originalEnterpriseFlag
    }
  })

  it('redacts every AWS ARN and 12-digit account ID from Error and EnterpriseKmsError summaries', () => {
    const rawAwsMessage =
      'User: arn:aws:sts::123456789012:assumed-role/om-qa-kms-app-task/session-1 is not authorized to perform: kms:Encrypt on resource: arn:aws:kms:eu-central-1:987654321098:key/11111111-2222-3333-4444-555555555555 (account 123456789012)'

    const redactedError = redactErrorSummary(new Error(rawAwsMessage))
    expect(redactedError).not.toContain('123456789012')
    expect(redactedError).not.toContain('987654321098')
    expect(redactedError).not.toContain('arn:aws:')
    expect(redactedError).not.toContain('om-qa-kms-app-task')
    expect(redactedError).not.toContain('11111111-2222-3333-4444-555555555555')
    expect(() => assertNoSensitiveLeak(redactedError, 'redacted Error')).not.toThrow()

    const redactedKmsError = redactErrorSummary(
      new EnterpriseKmsError('wrap_failed', `Failed on ${rawAwsMessage}`),
    )
    expect(redactedKmsError).toMatch(/^EnterpriseKmsError\(wrap_failed\):/)
    expect(() => assertNoSensitiveLeak(redactedKmsError, 'redacted EnterpriseKmsError')).not.toThrow()
  })

  it('validates OM_KMS_LIVE_MODE and rejects unknown values instead of falling back to full mode', () => {
    expect(parseLiveSmokeMode(undefined)).toBe('full')
    expect(parseLiveSmokeMode('   ')).toBe('full')
    expect(parseLiveSmokeMode('full')).toBe('full')
    expect(parseLiveSmokeMode('readonly-recovery')).toBe('readonly-recovery')
    expect(parseLiveSmokeMode('denied')).toBe('denied')

    expect(() => parseLiveSmokeMode('readonly')).toThrow(/Invalid OM_KMS_LIVE_MODE/)
    expect(() => parseLiveSmokeMode('deny')).toThrow(/Invalid OM_KMS_LIVE_MODE/)
  })

  it('validates readonly-recovery fixture payloads with Zod', () => {
    const valid = readonlyRecoveryFixtureSchema.safeParse({
      wrappedBlobBase64: 'AQID',
      kekRef: TEST_KEY_ARN,
      expectedDekSha256: 'a'.repeat(64),
      logicalKeyId: 'qa-tenant-01',
      deploymentNamespace: 'om-kms-live-qa',
    })
    expect(valid.success).toBe(true)

    const badHash = readonlyRecoveryFixtureSchema.safeParse({
      wrappedBlobBase64: 'AQID',
      kekRef: TEST_KEY_ARN,
      expectedDekSha256: 'not-a-sha256',
      logicalKeyId: 'qa-tenant-01',
      deploymentNamespace: 'om-kms-live-qa',
    })
    expect(badHash.success).toBe(false)
  })

  it('accepts AWS KMS AccessDeniedException causes for wrap() and probe() while enforcing sanitized messages', async () => {
    const { server, endpoint } = await startKmsStubServer((_req, res) => {
      res.writeHead(400, { 'Content-Type': 'application/x-amz-json-1.1' })
      res.end(
        JSON.stringify({
          __type: 'AccessDeniedException',
          message:
            'User: arn:aws:sts::123456789012:assumed-role/om-qa-denied/s is not authorized to perform: kms:Encrypt on resource: arn:aws:kms:eu-central-1:111122223333:key/11111111-2222-3333-4444-555555555555',
        }),
      )
    })
    const parsed = awsKmsDriverSettingsSchema.safeParse({
      keyArn: TEST_KEY_ARN,
      deploymentNamespace: 'om-kms-live-qa',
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
    try {
      const wrapErr = await adapter
        .wrap({
          dekBytes: crypto.randomBytes(32),
          context: createEnvelopeContext(),
          signal: new AbortController().signal,
          deadlineMs: 3_000,
        })
        .catch((err: unknown) => err)
      expect(() => assertAwsAccessDeniedError(wrapErr, 'wrap_failed', 'wrap() error message')).not.toThrow()

      const probeErr = await adapter
        .probe({ signal: new AbortController().signal, deadlineMs: 3_000 })
        .catch((err: unknown) => err)
      expect(() => assertAwsAccessDeniedError(probeErr, 'unavailable', 'probe() error message')).not.toThrow()
    } finally {
      adapter.close()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }

    const leakedCause = new KMSServiceException({
      name: 'AccessDeniedException',
      $fault: 'client',
      $metadata: { httpStatusCode: 400 },
      message: 'Access denied',
    })
    const leakedError = new EnterpriseKmsError(
      'wrap_failed',
      `Failed on ${TEST_KEY_ARN}`,
      { cause: leakedCause },
    )
    expect(() => assertAwsAccessDeniedError(leakedError, 'wrap_failed', 'leaked wrap()')).toThrow(
      /Sensitive AWS identifier leaked/,
    )
  })

  it('rejects missing credentials, timeouts, transport failures, and non-auth KMS errors in denied assertions', async () => {
    const missingCredsParsed = awsKmsDriverSettingsSchema.safeParse({
      keyArn: TEST_KEY_ARN,
      deploymentNamespace: 'om-kms-live-qa',
      endpoint: 'http://127.0.0.1:1',
      maxAttempts: 1,
    })
    expect(missingCredsParsed.success).toBe(true)
    if (!missingCredsParsed.success) return

    const noCredsAdapter = createAwsKmsEnvelopeAdapter(missingCredsParsed.data, {
      clientConfig: {
        credentials: async () => {
          const err = new Error('Could not load credentials from any providers')
          err.name = 'CredentialsProviderError'
          throw err
        },
      },
    })
    try {
      const noCredsWrapErr = await noCredsAdapter
        .wrap({
          dekBytes: crypto.randomBytes(32),
          context: createEnvelopeContext(),
          signal: new AbortController().signal,
          deadlineMs: 3_000,
        })
        .catch((err: unknown) => err)
      expect(noCredsWrapErr).toMatchObject({ code: 'wrap_failed' })
      expect(() => assertAwsAccessDeniedError(noCredsWrapErr, 'wrap_failed', 'missing-creds wrap()')).toThrow(
        /Expected AWS KMS AccessDeniedException cause.*CredentialsProviderError/,
      )

      const noCredsProbeErr = await noCredsAdapter
        .probe({ signal: new AbortController().signal, deadlineMs: 3_000 })
        .catch((err: unknown) => err)
      expect(noCredsProbeErr).toMatchObject({ code: 'unavailable' })
      expect(() => assertAwsAccessDeniedError(noCredsProbeErr, 'unavailable', 'missing-creds probe()')).toThrow(
        /Expected AWS KMS AccessDeniedException cause.*CredentialsProviderError/,
      )
    } finally {
      noCredsAdapter.close()
    }

    const hangingServer = await startKmsStubServer((_req, _res) => {
      // Intentionally never respond so AbortSignal.timeout triggers a real timeout error.
    })
    const timeoutParsed = awsKmsDriverSettingsSchema.safeParse({
      keyArn: TEST_KEY_ARN,
      deploymentNamespace: 'om-kms-live-qa',
      endpoint: hangingServer.endpoint,
      maxAttempts: 1,
      requestTimeoutMs: 500,
    })
    expect(timeoutParsed.success).toBe(true)
    if (!timeoutParsed.success) return
    const timeoutAdapter = createAwsKmsEnvelopeAdapter(timeoutParsed.data, {
      clientConfig: {
        credentials: { accessKeyId: 'test-access-key', secretAccessKey: 'test-secret-key' },
      },
    })
    try {
      const timeoutWrapErr = await timeoutAdapter
        .wrap({
          dekBytes: crypto.randomBytes(32),
          context: createEnvelopeContext(),
          signal: new AbortController().signal,
          deadlineMs: 100,
        })
        .catch((err: unknown) => err)
      expect(timeoutWrapErr).toMatchObject({ code: 'wrap_failed' })
      expect(() => assertAwsAccessDeniedError(timeoutWrapErr, 'wrap_failed', 'timeout wrap()')).toThrow(
        /Expected AWS KMS AccessDeniedException cause/,
      )

      const timeoutProbeErr = await timeoutAdapter
        .probe({ signal: new AbortController().signal, deadlineMs: 100 })
        .catch((err: unknown) => err)
      expect(timeoutProbeErr).toMatchObject({ code: 'unavailable' })
      expect(() => assertAwsAccessDeniedError(timeoutProbeErr, 'unavailable', 'timeout probe()')).toThrow(
        /Expected AWS KMS AccessDeniedException cause/,
      )
    } finally {
      timeoutAdapter.close()
      hangingServer.server.closeAllConnections()
      await new Promise<void>((resolve) => hangingServer.server.close(() => resolve()))
    }

    const disabledServer = await startKmsStubServer((_req, res) => {
      res.writeHead(400, { 'Content-Type': 'application/x-amz-json-1.1' })
      res.end(JSON.stringify({ __type: 'DisabledException', message: 'Key is disabled' }))
    })
    const disabledParsed = awsKmsDriverSettingsSchema.safeParse({
      keyArn: TEST_KEY_ARN,
      deploymentNamespace: 'om-kms-live-qa',
      endpoint: disabledServer.endpoint,
      maxAttempts: 1,
    })
    expect(disabledParsed.success).toBe(true)
    if (!disabledParsed.success) return
    const disabledAdapter = createAwsKmsEnvelopeAdapter(disabledParsed.data, {
      clientConfig: {
        credentials: { accessKeyId: 'test-access-key', secretAccessKey: 'test-secret-key' },
      },
    })
    try {
      const disabledErr = await disabledAdapter
        .wrap({
          dekBytes: crypto.randomBytes(32),
          context: createEnvelopeContext(),
          signal: new AbortController().signal,
          deadlineMs: 3_000,
        })
        .catch((err: unknown) => err)
      expect(disabledErr).toMatchObject({ code: 'wrap_failed' })
      expect(() => assertAwsAccessDeniedError(disabledErr, 'wrap_failed', 'disabled wrap()')).toThrow(
        /Expected AWS KMS AccessDeniedException cause.*DisabledException/,
      )
    } finally {
      disabledAdapter.close()
      await new Promise<void>((resolve) => disabledServer.server.close(() => resolve()))
    }

    const closedServer = await startKmsStubServer((_req, res) => res.end())
    const closedEndpoint = closedServer.endpoint
    await new Promise<void>((resolve) => closedServer.server.close(() => resolve()))
    const transportParsed = awsKmsDriverSettingsSchema.safeParse({
      keyArn: TEST_KEY_ARN,
      deploymentNamespace: 'om-kms-live-qa',
      endpoint: closedEndpoint,
      maxAttempts: 1,
    })
    expect(transportParsed.success).toBe(true)
    if (!transportParsed.success) return
    const transportAdapter = createAwsKmsEnvelopeAdapter(transportParsed.data, {
      clientConfig: {
        credentials: { accessKeyId: 'test-access-key', secretAccessKey: 'test-secret-key' },
      },
    })
    try {
      const transportErr = await transportAdapter
        .probe({ signal: new AbortController().signal, deadlineMs: 3_000 })
        .catch((err: unknown) => err)
      expect(transportErr).toMatchObject({ code: 'unavailable' })
      expect(() => assertAwsAccessDeniedError(transportErr, 'unavailable', 'transport probe()')).toThrow(
        /Expected AWS KMS AccessDeniedException cause/,
      )
    } finally {
      transportAdapter.close()
    }
  })
})
