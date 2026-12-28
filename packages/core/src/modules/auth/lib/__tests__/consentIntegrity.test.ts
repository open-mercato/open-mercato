
jest.mock('@open-mercato/shared/lib/logger', () => {
  const globalStore = globalThis as typeof globalThis & { __omTestLoggerMock?: Record<string, jest.Mock> }
  if (!globalStore.__omTestLoggerMock) {
    const mocked: Record<string, jest.Mock> = {
      debug: jest.fn(),
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
      child: jest.fn(),
    }
    mocked.child.mockImplementation(() => mocked)
    globalStore.__omTestLoggerMock = mocked
  }
  const mocked = globalStore.__omTestLoggerMock
  return { createLogger: jest.fn(() => mocked) }
})

const mockLogger = jest.requireMock('@open-mercato/shared/lib/logger').createLogger('test') as {
  debug: jest.Mock
  info: jest.Mock
  warn: jest.Mock
  error: jest.Mock
}

type ConsentIntegrityModule = typeof import('@open-mercato/core/modules/auth/lib/consentIntegrity')

const sampleInput = {
  userId: '11111111-1111-4111-8111-111111111111',
  consentType: 'marketing',
  isGranted: true,
  grantedAt: new Date('2026-01-01T00:00:00.000Z'),
  withdrawnAt: null,
  ipAddress: '203.0.113.7',
  source: 'portal',
}

function loadModule(): ConsentIntegrityModule {
  let mod: ConsentIntegrityModule | undefined
  jest.isolateModules(() => {
    mod = require('@open-mercato/core/modules/auth/lib/consentIntegrity')
  })
  if (!mod) throw new Error('failed to load consentIntegrity module')
  return mod
}

describe('consentIntegrity secret resolution', () => {
  const originalEnv = { ...process.env }

  beforeEach(() => {
    delete process.env.CONSENT_INTEGRITY_SECRET
    delete process.env.AUTH_SECRET
    delete process.env.NEXTAUTH_SECRET
    delete process.env.JWT_SECRET
    delete process.env.NODE_ENV
  })

  afterEach(() => {
    process.env = { ...originalEnv }
    jest.restoreAllMocks()
  })

  it('refuses to compute a hash in production when no secret is configured', () => {
    process.env.NODE_ENV = 'production'
    const { computeConsentIntegrityHash } = loadModule()

    expect(() => computeConsentIntegrityHash(sampleInput)).toThrow(/Refusing to compute or verify/)
  })

  it('refuses to verify a hash in production when no secret is configured', () => {
    process.env.NODE_ENV = 'production'
    const { verifyConsentIntegrityHash } = loadModule()

    expect(() => verifyConsentIntegrityHash(sampleInput, 'deadbeef')).toThrow(/Refusing to compute or verify/)
  })

  it('does not fall back to a hardcoded literal key in production', () => {
    process.env.NODE_ENV = 'production'
    const { computeConsentIntegrityHash } = loadModule()

    expect(() => computeConsentIntegrityHash(sampleInput)).toThrow()
  })

  it('produces a different hash with a real secret than with the dev-only default', () => {
    process.env.NODE_ENV = 'development'
    jest.spyOn(console, 'warn').mockImplementation(() => {})

    process.env.CONSENT_INTEGRITY_SECRET = 'a-real-secret'
    const { computeConsentIntegrityHash: computeWithSecret } = loadModule()
    const withSecret = computeWithSecret(sampleInput)

    delete process.env.CONSENT_INTEGRITY_SECRET
    const { computeConsentIntegrityHash: computeDev } = loadModule()
    const devHash = computeDev(sampleInput)

    expect(withSecret).not.toEqual(devHash)
  })

  it('uses the configured CONSENT_INTEGRITY_SECRET in production without throwing', () => {
    process.env.NODE_ENV = 'production'
    process.env.CONSENT_INTEGRITY_SECRET = 'prod-secret'
    const { computeConsentIntegrityHash } = loadModule()

    expect(() => computeConsentIntegrityHash(sampleInput)).not.toThrow()
  })

  it('falls back to NEXTAUTH_SECRET in production without throwing', () => {
    process.env.NODE_ENV = 'production'
    process.env.NEXTAUTH_SECRET = 'nextauth-prod-secret'
    const { computeConsentIntegrityHash } = loadModule()

    expect(() => computeConsentIntegrityHash(sampleInput)).not.toThrow()
  })

  it('falls back to AUTH_SECRET in production without throwing', () => {
    process.env.NODE_ENV = 'production'
    process.env.AUTH_SECRET = 'auth-prod-secret'
    const { computeConsentIntegrityHash } = loadModule()

    expect(() => computeConsentIntegrityHash(sampleInput)).not.toThrow()
  })

  it('falls back to JWT_SECRET in production without throwing', () => {
    process.env.NODE_ENV = 'production'
    process.env.JWT_SECRET = 'jwt-prod-secret'
    const { computeConsentIntegrityHash } = loadModule()

    expect(() => computeConsentIntegrityHash(sampleInput)).not.toThrow()
  })

  it('emits the missing-secret warning once outside production and still computes a hash', () => {
    process.env.NODE_ENV = 'development'
    mockLogger.warn.mockClear()
    const warnSpy = mockLogger.warn
    const { computeConsentIntegrityHash } = loadModule()

    const first = computeConsentIntegrityHash(sampleInput)
    const second = computeConsentIntegrityHash(sampleInput)

    expect(first).toEqual(second)
    expect(warnSpy).toHaveBeenCalledTimes(1)
  })

  it('round-trips compute and verify when a secret is configured', () => {
    process.env.CONSENT_INTEGRITY_SECRET = 'round-trip-secret'
    const { computeConsentIntegrityHash, verifyConsentIntegrityHash } = loadModule()

    const hash = computeConsentIntegrityHash(sampleInput)
    expect(verifyConsentIntegrityHash(sampleInput, hash)).toBe(true)
    expect(verifyConsentIntegrityHash({ ...sampleInput, isGranted: false }, hash)).toBe(false)
  })
})

describe('consentIntegrity versioned golden vectors, prefix dispatch, and salt round-trip', () => {
  const originalEnv = { ...process.env }

  beforeEach(() => {
    process.env.CONSENT_INTEGRITY_SECRET = 'golden-test-secret'
  })

  afterEach(() => {
    process.env = { ...originalEnv }
  })

  it('locks frozen v1, v2 state, and cev1 event golden vectors', () => {
    const {
      computeConsentIntegrityHash,
      computeConsentStateIntegrityHash,
      computeConsentEventIntegrityHash,
      verifyConsentIntegrityHash,
      verifyConsentEventIntegrityHash,
      buildConsentEventV1Payload,
    } = loadModule()

    const v1Input = {
      userId: '11111111-1111-4111-8111-111111111111',
      consentType: 'marketing_email',
      isGranted: true,
      grantedAt: new Date('2026-01-01T00:00:00.000Z'),
      withdrawnAt: null,
      ipAddress: '203.0.113.7',
      source: 'onboarding',
    }
    const v1Hash = computeConsentIntegrityHash(v1Input)
    expect(v1Hash).toBe('bdfb30a12a143b3a80c336eaa5b33d52a0c624124d3cfecc9d3d2ade94ccd225')
    expect(verifyConsentIntegrityHash(v1Input, v1Hash)).toBe(true)

    const v2Input = {
      userId: '11111111-1111-4111-8111-111111111111',
      tenantId: '22222222-2222-4222-8222-222222222222',
      consentType: 'terms',
      isGranted: true,
      grantedAt: new Date('2026-01-01T00:00:00.000Z'),
      withdrawnAt: null,
      ipAddress: '203.0.113.7',
      source: 'onboarding',
      documentId: '33333333-3333-4333-8333-333333333333',
      documentKind: 'terms',
      documentVersion: 2,
      documentContentHash: 'sha256:abcdef0123456789',
    }
    const v2Hash = computeConsentStateIntegrityHash(v2Input)
    expect(v2Hash).toBe('v2:884cf3ba260796b53c010a267156249b5409e7e01aa6d52cebf7a8f81dec3bc2')
    expect(verifyConsentIntegrityHash(v2Input, v2Hash)).toBe(true)
    expect(verifyConsentIntegrityHash({ ...v2Input, documentVersion: 3 }, v2Hash)).toBe(false)

    // Unknown prefixes must fail closed.
    expect(verifyConsentIntegrityHash(v2Input, 'v3:884cf3ba260796b53c010a267156249b5409e7e01aa6d52cebf7a8f81dec3bc2')).toBe(false)
    expect(verifyConsentIntegrityHash(v2Input, 'cev1:547c2e0603f1baac07f5e67c63b15b8c891fb6cceb382ac13b33066f4055ea3b')).toBe(false)

    const subjectRef = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
    const cev1Input = {
      subjectRef,
      tenantId: '22222222-2222-4222-8222-222222222222',
      consentType: 'terms',
      action: 'granted' as const,
      occurredAt: new Date('2026-01-01T00:00:00.000Z'),
      source: 'onboarding',
      documentId: '33333333-3333-4333-8333-333333333333',
      documentKind: 'terms',
      documentVersion: 2,
      documentContentHash: 'sha256:abcdef0123456789',
    }
    const cev1Payload = buildConsentEventV1Payload(cev1Input)
    expect(cev1Payload).toContain(subjectRef)
    expect(cev1Payload).not.toContain('203.0.113.7')
    expect(cev1Payload).not.toContain('11111111-1111-4111-8111-111111111111')

    const cev1Hash = computeConsentEventIntegrityHash(cev1Input)
    expect(cev1Hash).toBe('cev1:547c2e0603f1baac07f5e67c63b15b8c891fb6cceb382ac13b33066f4055ea3b')
    expect(verifyConsentEventIntegrityHash(cev1Input, cev1Hash)).toBe(true)
    expect(verifyConsentEventIntegrityHash(cev1Input, v2Hash)).toBe(false)
  })

  it('round-trips base64 salt through AES-GCM string encryption to the identical 32 bytes', () => {
    const { encryptWithAesGcm, decryptWithAesGcm } = require('@open-mercato/shared/lib/encryption/aes')
    const { generateConsentSubjectSalt, deriveConsentSubjectRef } = loadModule()

    const salt = generateConsentSubjectSalt()
    const rawBytes = Buffer.from(salt, 'base64')
    expect(rawBytes.length).toBe(32)

    const dek = Buffer.alloc(32, 7).toString('base64')
    const sealed = encryptWithAesGcm(salt, dek).value
    expect(sealed).not.toBe(salt)
    const opened = decryptWithAesGcm(sealed, dek)
    expect(opened).toBe(salt)
    expect(Buffer.from(opened, 'base64').equals(rawBytes)).toBe(true)
    expect(deriveConsentSubjectRef(opened, '11111111-1111-4111-8111-111111111111'))
      .toBe(deriveConsentSubjectRef(salt, '11111111-1111-4111-8111-111111111111'))
  })
})

it('seals marketing wording evidence and preserves verification of legacy events', () => {
  const { computeConsentEventIntegrityHash, verifyConsentEventIntegrityHash } = loadModule()
  const event = {
    subjectRef: 'subject-ref',
    consentType: 'marketing_email',
    action: 'granted' as const,
    occurredAt: '2026-01-01T00:00:00.000Z',
  }
  const labeled = { ...event, labelKey: 'onboarding.form.marketingLabel', labelHash: 'a'.repeat(64) }
  const legacySeal = computeConsentEventIntegrityHash(event)
  const seal = computeConsentEventIntegrityHash(labeled)

  expect(legacySeal).toMatch(/^cev1:/)
  expect(seal).toMatch(/^cev2:/)
  expect(verifyConsentEventIntegrityHash(event, legacySeal)).toBe(true)
  expect(verifyConsentEventIntegrityHash(labeled, seal)).toBe(true)
  expect(verifyConsentEventIntegrityHash(event, seal)).toBe(false)
  expect(verifyConsentEventIntegrityHash({ ...labeled, labelKey: 'other' }, seal)).toBe(false)
  expect(verifyConsentEventIntegrityHash({ ...labeled, labelHash: 'b'.repeat(64) }, seal)).toBe(false)

  // Multi-byte UTF-8 tampered hash with identical UTF-16 length must return false without throwing RangeError
  const multiByteTampered = `${seal.slice(0, -1)}é`
  expect(multiByteTampered.length).toBe(seal.length)
  expect(verifyConsentEventIntegrityHash(labeled, multiByteTampered)).toBe(false)
})
