import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import {
  EnterpriseKmsError,
  buildCanonicalEnvelopeContext,
} from '@open-mercato/enterprise/modules/encryption_keys/lib/index'
import {
  AWS_KMS_DRIVER_ID,
  AWS_KMS_WRAP_FORMAT,
  awsKmsDriverSettingsSchema,
  createAwsKmsEnvelopeAdapter,
} from '../src/index'

const SENSITIVE_PATTERN = /\b\d{12}\b|arn:aws[-a-z]*:/i

function assertNoSensitiveLeak(text: string, label: string): void {
  if (SENSITIVE_PATTERN.test(text)) {
    throw new Error(`[live-smoke] Sensitive AWS identifier leaked in ${label}.`)
  }
}

function redactErrorSummary(error: unknown): string {
  if (error instanceof EnterpriseKmsError) {
    return `EnterpriseKmsError(${error.code}): ${error.message.replace(SENSITIVE_PATTERN, '<redacted>')}`
  }
  const msg = error instanceof Error ? error.message : String(error)
  return msg.replace(SENSITIVE_PATTERN, '<redacted>')
}

async function runStage(name: string, fn: () => Promise<string | void>): Promise<void> {
  const started = Date.now()
  try {
    const detail = await fn()
    const ms = Date.now() - started
    console.log(`[kms-live] PASS (${ms}ms): ${name}${detail ? ` — ${detail}` : ''}`)
  } catch (error) {
    const ms = Date.now() - started
    console.error(`[kms-live] FAIL (${ms}ms): ${name} — ${redactErrorSummary(error)}`)
    throw error
  }
}

async function main(): Promise<void> {
  if (process.env.OM_KMS_LIVE_APPROVED !== '1') {
    throw new Error('Live KMS smoke requires OM_KMS_LIVE_APPROVED=1.')
  }
  if (process.env.OM_ENABLE_ENTERPRISE_MODULES !== 'true') {
    throw new Error('Live KMS smoke requires OM_ENABLE_ENTERPRISE_MODULES=true.')
  }

  const keyArn = process.env.OM_AWS_KMS_KEY_ARN?.trim()
  if (!keyArn) {
    throw new Error('OM_AWS_KMS_KEY_ARN is required.')
  }
  const secondaryKeyArn = process.env.OM_AWS_KMS_SECONDARY_KEY_ARN?.trim()
  const aliasArn = process.env.OM_AWS_KMS_ALIAS_ARN?.trim()
  const deploymentNamespace = process.env.OM_KMS_DEPLOYMENT_NAMESPACE?.trim() || 'om-kms-live-qa'
  const mode = (process.env.OM_KMS_LIVE_MODE?.trim() || 'full') as 'full' | 'readonly-recovery' | 'denied'

  const parsed = awsKmsDriverSettingsSchema.safeParse({
    keyArn,
    region: process.env.OM_AWS_KMS_REGION?.trim() || undefined,
    deploymentNamespace,
    profileId: process.env.OM_KMS_PROFILE_ID?.trim() || 'aws-live-qa',
    allowedHistoricalKeyArns: secondaryKeyArn ? [secondaryKeyArn] : undefined,
  })
  if (!parsed.success) {
    throw new Error('Invalid AWS KMS driver settings for live smoke.')
  }
  const settings = parsed.data

  if (mode === 'denied') {
    const adapter = createAwsKmsEnvelopeAdapter(settings)
    try {
      await runStage('denied: probe() fails closed without leaking ARN/account', async () => {
        await assert.rejects(
          () => adapter.probe({ signal: AbortSignal.timeout(5_000), deadlineMs: 5_000 }),
          (err: unknown) => {
            assert(err instanceof EnterpriseKmsError, 'Expected EnterpriseKmsError')
            assert.equal(err.code, 'unavailable')
            assertNoSensitiveLeak(err.message, 'probe() error message')
            return true
          },
        )
      })
      await runStage('denied: wrap() fails closed without leaking ARN/account', async () => {
        const dekBytes = crypto.randomBytes(32)
        const context = buildCanonicalEnvelopeContext({
          deploymentNamespace,
          scopeKind: 'tenant',
          logicalKeyId: 'qa-denied-tenant',
          generation: 1,
          driverId: AWS_KMS_DRIVER_ID,
          kekIdentity: settings.keyArn,
        })
        await assert.rejects(
          () => adapter.wrap({ dekBytes, context, signal: AbortSignal.timeout(5_000), deadlineMs: 5_000 }),
          (err: unknown) => {
            assert(err instanceof EnterpriseKmsError, 'Expected EnterpriseKmsError')
            assert.equal(err.code, 'wrap_failed')
            assertNoSensitiveLeak(err.message, 'wrap() error message')
            return true
          },
        )
      })
    } finally {
      await adapter.close?.()
    }
    return
  }

  if (mode === 'readonly-recovery') {
    const blobFile = process.env.OM_AWS_KMS_LIVE_BLOB_FILE?.trim()
    if (!blobFile) {
      throw new Error('OM_AWS_KMS_LIVE_BLOB_FILE is required in readonly-recovery mode.')
    }
    const fixture = JSON.parse(fs.readFileSync(blobFile, 'utf8')) as {
      wrappedBlobBase64: string
      kekRef: string
      expectedDekSha256: string
      logicalKeyId: string
      deploymentNamespace: string
    }
    const roParsed = awsKmsDriverSettingsSchema.safeParse({
      keyArn: fixture.kekRef,
      deploymentNamespace: fixture.deploymentNamespace,
      profileId: 'aws-recovery-ro',
    })
    assert(roParsed.success, 'Recovery settings must parse')
    const adapter = createAwsKmsEnvelopeAdapter(roParsed.data)
    try {
      await runStage('readonly-recovery: unwrap() succeeds with kms:Decrypt only', async () => {
        const context = buildCanonicalEnvelopeContext({
          deploymentNamespace: fixture.deploymentNamespace,
          scopeKind: 'tenant',
          logicalKeyId: fixture.logicalKeyId,
          generation: 1,
          driverId: AWS_KMS_DRIVER_ID,
          kekIdentity: fixture.kekRef,
        })
        const unwrapped = await adapter.unwrap({
          wrappedBlob: Buffer.from(fixture.wrappedBlobBase64, 'base64'),
          kekRef: fixture.kekRef,
          wrapFormat: AWS_KMS_WRAP_FORMAT,
          context,
          signal: AbortSignal.timeout(5_000),
          deadlineMs: 5_000,
        })
        const sha = crypto.createHash('sha256').update(unwrapped).digest('hex')
        assert.equal(sha, fixture.expectedDekSha256)
      })
      await runStage('readonly-recovery: wrap() is denied without leaking ARN/account', async () => {
        const context = buildCanonicalEnvelopeContext({
          deploymentNamespace: fixture.deploymentNamespace,
          scopeKind: 'tenant',
          logicalKeyId: fixture.logicalKeyId,
          generation: 1,
          driverId: AWS_KMS_DRIVER_ID,
          kekIdentity: fixture.kekRef,
        })
        await assert.rejects(
          () =>
            adapter.wrap({
              dekBytes: crypto.randomBytes(32),
              context,
              signal: AbortSignal.timeout(5_000),
              deadlineMs: 5_000,
            }),
          (err: unknown) => {
            assert(err instanceof EnterpriseKmsError)
            assert.equal(err.code, 'wrap_failed')
            assertNoSensitiveLeak(err.message, 'readonly wrap() error message')
            return true
          },
        )
      })
      await runStage('readonly-recovery: probe() fails closed without Encrypt grant', async () => {
        await assert.rejects(
          () => adapter.probe({ signal: AbortSignal.timeout(5_000), deadlineMs: 5_000 }),
          (err: unknown) => {
            assert(err instanceof EnterpriseKmsError)
            assert.equal(err.code, 'unavailable')
            assertNoSensitiveLeak(err.message, 'readonly probe() error message')
            return true
          },
        )
      })
    } finally {
      await adapter.close?.()
    }
    return
  }

  // Full live qualification mode
  await runStage('schema: rejects alias ARN, region mismatch, and remote HTTP endpoint', async () => {
    const candidateAlias = aliasArn || `arn:aws:kms:${settings.region}:111122223333:alias/om-qa-rejected`
    const aliasCheck = awsKmsDriverSettingsSchema.safeParse({
      keyArn: candidateAlias,
      deploymentNamespace,
    })
    assert(!aliasCheck.success, 'Alias ARN must be rejected')

    const wrongRegion = settings.region === 'eu-central-1' ? 'us-east-1' : 'eu-central-1'
    const regionCheck = awsKmsDriverSettingsSchema.safeParse({
      keyArn: settings.keyArn,
      region: wrongRegion,
      deploymentNamespace,
    })
    assert(!regionCheck.success, 'Region mismatch must be rejected')

    const httpCheck = awsKmsDriverSettingsSchema.safeParse({
      keyArn: settings.keyArn,
      endpoint: 'http://kms.example.com',
      deploymentNamespace,
    })
    assert(!httpCheck.success, 'Non-localhost HTTP endpoint must be rejected')
  })

  const adapter = createAwsKmsEnvelopeAdapter(settings)
  try {
    await runStage('probe(): live AWS KMS Encrypt+Decrypt readiness check', async () => {
      await adapter.probe({ signal: AbortSignal.timeout(5_000), deadlineMs: 5_000 })
    })

    const dek = crypto.randomBytes(32)
    const context = buildCanonicalEnvelopeContext({
      deploymentNamespace,
      scopeKind: 'tenant',
      logicalKeyId: 'qa-live-tenant-01',
      generation: 1,
      driverId: AWS_KMS_DRIVER_ID,
      kekIdentity: settings.keyArn,
    })

    let wrappedBlob!: Buffer
    let kekRef!: string
    await runStage('wrap(): encrypts 32-byte DEK with canonical key ARN and EncryptionContext', async () => {
      const res = await adapter.wrap({
        dekBytes: dek,
        context,
        signal: AbortSignal.timeout(5_000),
        deadlineMs: 5_000,
      })
      assert.equal(res.wrapFormat, AWS_KMS_WRAP_FORMAT)
      assert.equal(res.kekRef, settings.keyArn)
      assert(res.wrappedBlob.byteLength > 0, 'wrappedBlob must be non-empty')
      wrappedBlob = res.wrappedBlob
      kekRef = res.kekRef
    })

    await runStage('unwrap(): decrypts wrapped DEK byte-for-byte with matching context', async () => {
      const unwrapped = await adapter.unwrap({
        wrappedBlob,
        kekRef,
        wrapFormat: AWS_KMS_WRAP_FORMAT,
        context,
        signal: AbortSignal.timeout(5_000),
        deadlineMs: 5_000,
      })
      assert(crypto.timingSafeEqual(unwrapped, dek), 'Unwrapped DEK must match original DEK')
    })

    await runStage('unwrap(): rejects swapped EncryptionContext (cross-scope tampering)', async () => {
      const wrongContext = buildCanonicalEnvelopeContext({
        deploymentNamespace,
        scopeKind: 'tenant',
        logicalKeyId: 'qa-live-tenant-02',
        generation: 1,
        driverId: AWS_KMS_DRIVER_ID,
        kekIdentity: settings.keyArn,
      })
      await assert.rejects(
        () =>
          adapter.unwrap({
            wrappedBlob,
            kekRef,
            wrapFormat: AWS_KMS_WRAP_FORMAT,
            context: wrongContext,
            signal: AbortSignal.timeout(5_000),
            deadlineMs: 5_000,
          }),
        (err: unknown) => {
          assert(err instanceof EnterpriseKmsError)
          assert.equal(err.code, 'unwrap_failed')
          assertNoSensitiveLeak(err.message, 'context mismatch error')
          return true
        },
      )
    })

    await runStage('unwrap(): rejects unsupported wrapFormat', async () => {
      await assert.rejects(
        () =>
          adapter.unwrap({
            wrappedBlob,
            kekRef,
            wrapFormat: 'unknown-format-v0',
            context,
            signal: AbortSignal.timeout(5_000),
            deadlineMs: 5_000,
          }),
        (err: unknown) => err instanceof EnterpriseKmsError && err.code === 'envelope_corrupted',
      )
    })

    await runStage('unwrap(): rejects kekRef outside configured allowlist', async () => {
      const unallowedArn = `arn:aws:kms:${settings.region}:111122223333:key/00000000-0000-0000-0000-000000000000`
      await assert.rejects(
        () =>
          adapter.unwrap({
            wrappedBlob,
            kekRef: unallowedArn,
            wrapFormat: AWS_KMS_WRAP_FORMAT,
            context,
            signal: AbortSignal.timeout(5_000),
            deadlineMs: 5_000,
          }),
        (err: unknown) => err instanceof EnterpriseKmsError && err.code === 'kek_not_allowed',
      )
    })

    if (secondaryKeyArn) {
      await runStage('historical allowlist: secondary adapter unwraps primary blob & wraps under secondary', async () => {
        const secondaryParsed = awsKmsDriverSettingsSchema.safeParse({
          keyArn: secondaryKeyArn,
          deploymentNamespace,
          profileId: 'aws-live-qa-secondary',
          allowedHistoricalKeyArns: [settings.keyArn],
        })
        assert(secondaryParsed.success, 'Secondary settings must parse')
        const secondaryAdapter = createAwsKmsEnvelopeAdapter(secondaryParsed.data)
        try {
          const unwrappedHistorical = await secondaryAdapter.unwrap({
            wrappedBlob,
            kekRef: settings.keyArn,
            wrapFormat: AWS_KMS_WRAP_FORMAT,
            context,
            signal: AbortSignal.timeout(5_000),
            deadlineMs: 5_000,
          })
          assert(crypto.timingSafeEqual(unwrappedHistorical, dek), 'Historical unwrap must match original DEK')

          const secondaryContext = buildCanonicalEnvelopeContext({
            deploymentNamespace,
            scopeKind: 'tenant',
            logicalKeyId: 'qa-live-tenant-01',
            generation: 1,
            driverId: AWS_KMS_DRIVER_ID,
            kekIdentity: secondaryParsed.data.keyArn,
          })
          const wrappedSecondary = await secondaryAdapter.wrap({
            dekBytes: dek,
            context: secondaryContext,
            signal: AbortSignal.timeout(5_000),
            deadlineMs: 5_000,
          })
          assert.equal(wrappedSecondary.kekRef, secondaryParsed.data.keyArn)
        } finally {
          await secondaryAdapter.close?.()
        }
      })
    }

    await runStage('cancellation: respects pre-aborted AbortSignal', async () => {
      const controller = new AbortController()
      controller.abort()
      await assert.rejects(
        () =>
          adapter.wrap({
            dekBytes: dek,
            context,
            signal: controller.signal,
            deadlineMs: 5_000,
          }),
        (err: unknown) => err instanceof EnterpriseKmsError && err.code === 'wrap_failed',
      )
    })
  } finally {
    await adapter.close?.()
  }

  console.log('[kms-live] ALL CHECKS PASSED')
}

main().catch((error) => {
  console.error(`[kms-live] FATAL: ${redactErrorSummary(error)}`)
  process.exitCode = 1
})
