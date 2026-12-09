import { EnterpriseKmsError } from '@open-mercato/enterprise/modules/encryption_keys/lib/index'
import {
  assertNoSensitiveLeak,
  parseLiveSmokeMode,
  readonlyRecoveryFixtureSchema,
  redactErrorSummary,
} from '../../scripts/live-smoke-helpers'

describe('live-smoke helpers', () => {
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
      kekRef: 'arn:aws:kms:eu-central-1:111122223333:key/11111111-2222-3333-4444-555555555555',
      expectedDekSha256: 'a'.repeat(64),
      logicalKeyId: 'qa-tenant-01',
      deploymentNamespace: 'om-kms-live-qa',
    })
    expect(valid.success).toBe(true)

    const badHash = readonlyRecoveryFixtureSchema.safeParse({
      wrappedBlobBase64: 'AQID',
      kekRef: 'arn:aws:kms:eu-central-1:111122223333:key/11111111-2222-3333-4444-555555555555',
      expectedDekSha256: 'not-a-sha256',
      logicalKeyId: 'qa-tenant-01',
      deploymentNamespace: 'om-kms-live-qa',
    })
    expect(badHash.success).toBe(false)
  })
})
