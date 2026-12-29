/** @jest-environment node */
import { randomBytes } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import { encryptWithAesGcm } from '@open-mercato/shared/lib/encryption/aes'
import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { KnownDevice, SignInAttempt, SignInNotificationIntent } from '../../data/entities'
import { SignInActivityService } from '../SignInActivityService'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
}))

jest.mock('../../lib/sign-in-activity-locks', () => ({
  lockSignInAttempt: jest.fn(async () => undefined),
  lockSignInDevice: jest.fn(async () => undefined),
}))

describe('SignInActivityService device recognition', () => {
  const tenantId = '11111111-1111-4111-8111-111111111111'
  const orgId = '22222222-2222-4222-8222-222222222222'
  const userId = '33333333-3333-4333-8333-333333333333'
  const chromeUa = 'Mozilla/5.0 (Windows NT 10.0) Chrome/131.0.0.0 Safari/537.36'
  const deviceA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
  const deviceB = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'

  function createHarness() {
    const knownDevices = new Map<string, { id: string; tenantId: string; userId: string; deviceKey: string; lastSeenAt: Date }>()
    const persistedAttempts: Array<Record<string, unknown>> = []
    const persistedIntents: Array<Record<string, unknown>> = []
    const receipts = new Map<string, { status: 'verified'; verifiedDevice: object }>()
    let idSeq = 0

    const txEm = {
      create: (entity: unknown, data: Record<string, unknown>) => ({ __entity: entity, ...data }),
      persist: (row: Record<string, unknown>) => {
        if (row.__entity === SignInAttempt) persistedAttempts.push(row)
        if (row.__entity === SignInNotificationIntent) persistedIntents.push(row)
      },
      flush: jest.fn(async () => undefined),
      count: jest.fn(async (_entity: unknown, where: { tenantId: string; userId: string }) =>
        [...knownDevices.values()].filter((d) => d.tenantId === where.tenantId && d.userId === where.userId).length,
      ),
      execute: jest.fn(async (sql: string, params: unknown[]) => {
        const normalizedSql = sql.trim().toLowerCase()
        if (normalizedSql.startsWith('insert into security_sign_in_mfa_receipts')) {
          const [, , attemptId, , device] = params as [string, string, string, Date, string]
          receipts.set(attemptId, { status: 'verified', verifiedDevice: JSON.parse(device) })
          return [{ id: attemptId }]
        }
        if (normalizedSql.startsWith('update security_sign_in_attempts')) {
          const [deviceKey, isNewDevice, tId, attemptId, uId] = params as [string, boolean, string, string, string]
          for (const attempt of persistedAttempts) {
            if (attempt.tenantId === tId && attempt.sourceAttemptId === attemptId && attempt.userId === uId) {
              attempt.deviceKey = deviceKey
              attempt.mfaStatus = 'verified'
              attempt.isNewDevice = isNewDevice
            }
          }
          return []
        }
        if (normalizedSql.startsWith('update')) {
          const [newKey, seenAt, tId, uId, legacyKey] = params as [string, Date, string, string, string]
          const legacy = knownDevices.get(`${tId}:${uId}:${legacyKey}`)
          if (!legacy) return []
          knownDevices.delete(`${tId}:${uId}:${legacyKey}`)
          knownDevices.set(`${tId}:${uId}:${newKey}`, { ...legacy, deviceKey: newKey, lastSeenAt: seenAt })
          return [{ id: legacy.id }]
        }
        const [tId, uId, deviceKey, firstSeenAt, lastSeenAt] = params as [string, string, string, Date, Date]
        const composite = `${tId}:${uId}:${deviceKey}`
        if (knownDevices.has(composite)) return []
        const id = `device-${++idSeq}`
        knownDevices.set(composite, { id, tenantId: tId, userId: uId, deviceKey, lastSeenAt: lastSeenAt ?? firstSeenAt })
        return [{ id }]
      }),
    }

    const em = {
      transactional: async <T>(cb: (em: unknown) => Promise<T>) => cb(txEm),
    } as unknown as EntityManager

    const testKey = randomBytes(32).toString('base64')
    const tenantEncryptionService = {
      encryptEntityPayload: jest.fn(async (_entityId: string, payload: Record<string, unknown>) => ({
        email: encryptWithAesGcm(String(payload.email), testKey).value,
        emailHash: 'v2:emailhash',
        ipAddress: payload.ipAddress ? encryptWithAesGcm(String(payload.ipAddress), testKey).value : null,
        ipHash: payload.ipAddress ? 'v2:iphash' : null,
        userAgent: payload.userAgent ? encryptWithAesGcm(String(payload.userAgent), testKey).value : null,
      })),
    } as unknown as TenantDataEncryptionService

    return {
      service: new SignInActivityService(em, tenantEncryptionService),
      knownDevices,
      persistedAttempts,
      persistedIntents,
      receipts,
    }
  }

  beforeEach(async () => {
    jest.clearAllMocks()
    jest.replaceProperty(process, 'env', {
      ...process.env,
      OM_SECURITY_SIGN_IN_ACTIVITY_ENABLED: 'true',
      OM_SECURITY_SIGN_IN_NOTIFY_NEW_DEVICE: 'true',
    })
  })

  afterEach(() => jest.restoreAllMocks())

  it('binds deviceKey to deviceId + UA so spoofing the same UA without the cookie triggers a new-device alert', async () => {
    const { findOneWithDecryption } = await import('@open-mercato/shared/lib/encryption/find')
    const harness = createHarness()

    ;(findOneWithDecryption as jest.Mock).mockImplementation(async (_em: unknown, entity: unknown, where: Record<string, unknown>) => {
      if (entity === KnownDevice) {
        return harness.knownDevices.get(`${where.tenantId}:${where.userId}:${where.deviceKey}`) ?? null
      }
      return null
    })

    const baseTime = new Date()

    // 1. Baseline login from deviceA -> not new (first device establishes baseline)
    await harness.service.recordSignInAttempt({
      tenantId,
      organizationId: orgId,
      userId,
      attemptId: '44444444-4444-4444-8444-444444444441',
      email: 'alice@example.test',
      result: 'success',
      reason: null,
      ip: '203.0.113.10',
      userAgent: chromeUa,
      deviceId: deviceA,
      occurredAt: baseTime,
    })
    expect(harness.persistedAttempts[0]).toMatchObject({
      deviceKey: `tok:${deviceA}|chrome|windows|desktop`,
      isNewDevice: false,
    })
    expect(harness.persistedIntents).toHaveLength(0)

    // 2. Repeat login from deviceA with same UA -> recognized, no new-device alert
    await harness.service.recordSignInAttempt({
      tenantId,
      organizationId: orgId,
      userId,
      attemptId: '44444444-4444-4444-8444-444444444442',
      email: 'alice@example.test',
      result: 'success',
      reason: null,
      ip: '203.0.113.10',
      userAgent: chromeUa,
      deviceId: deviceA,
      occurredAt: new Date(baseTime.getTime() + 1_000),
    })
    expect(harness.persistedAttempts[1]).toMatchObject({
      deviceKey: `tok:${deviceA}|chrome|windows|desktop`,
      isNewDevice: false,
    })
    expect(harness.persistedIntents).toHaveLength(0)

    // 3. Attacker spoofs identical Chrome/Windows UA without deviceA cookie (mints deviceB) -> triggers new-device alert
    await harness.service.recordSignInAttempt({
      tenantId,
      organizationId: orgId,
      userId,
      attemptId: '44444444-4444-4444-8444-444444444443',
      email: 'alice@example.test',
      result: 'success',
      reason: null,
      ip: '198.51.100.77',
      userAgent: chromeUa,
      deviceId: deviceB,
      occurredAt: new Date(baseTime.getTime() + 2_000),
    })
    expect(harness.persistedAttempts[2]).toMatchObject({
      deviceKey: `tok:${deviceB}|chrome|windows|desktop`,
      isNewDevice: true,
    })
    expect(harness.persistedIntents).toHaveLength(1)

    // 4. Legacy event without deviceId falls back to bare uaFingerprint
    await harness.service.recordSignInAttempt({
      tenantId,
      organizationId: orgId,
      userId,
      attemptId: '44444444-4444-4444-8444-444444444444',
      email: 'alice@example.test',
      result: 'success',
      reason: null,
      ip: '198.51.100.77',
      userAgent: chromeUa,
      occurredAt: new Date(baseTime.getTime() + 3_000),
    })
    expect(harness.persistedAttempts[3]).toMatchObject({
      deviceKey: 'chrome|windows|desktop',
      isNewDevice: true,
    })
  })

  it('adopts a pre-upgrade device row once instead of alerting, then still alerts on another cookie', async () => {
    const { findOneWithDecryption } = await import('@open-mercato/shared/lib/encryption/find')
    const harness = createHarness()
    harness.knownDevices.set(`${tenantId}:${userId}:chrome|windows|desktop`, {
      id: 'legacy-device',
      tenantId,
      userId,
      deviceKey: 'chrome|windows|desktop',
      lastSeenAt: new Date('2026-01-01T00:00:00Z'),
    })
    ;(findOneWithDecryption as jest.Mock).mockImplementation(async (_em: unknown, entity: unknown, where: Record<string, unknown>) => {
      if (entity === KnownDevice) {
        return harness.knownDevices.get(`${where.tenantId}:${where.userId}:${where.deviceKey}`) ?? null
      }
      return null
    })
    const baseTime = new Date()
    const signIn = (attemptSuffix: string, deviceId: string, offsetMs: number) =>
      harness.service.recordSignInAttempt({
        tenantId,
        organizationId: orgId,
        userId,
        attemptId: `44444444-4444-4444-8444-44444444445${attemptSuffix}`,
        email: 'alice@example.test',
        result: 'success',
        reason: null,
        ip: '203.0.113.10',
        userAgent: chromeUa,
        deviceId,
        occurredAt: new Date(baseTime.getTime() + offsetMs),
      })

    await signIn('1', deviceA, 0)
    expect(harness.persistedAttempts[0]).toMatchObject({
      deviceKey: `tok:${deviceA}|chrome|windows|desktop`,
      isNewDevice: false,
    })
    expect(harness.persistedIntents).toHaveLength(0)
    expect(harness.knownDevices.get(`${tenantId}:${userId}:tok:${deviceA}|chrome|windows|desktop`)?.id).toBe('legacy-device')
    expect(harness.knownDevices.has(`${tenantId}:${userId}:chrome|windows|desktop`)).toBe(false)

    await signIn('2', deviceB, 1_000)
    expect(harness.persistedAttempts[1]).toMatchObject({
      deviceKey: `tok:${deviceB}|chrome|windows|desktop`,
      isNewDevice: true,
    })
    expect(harness.persistedIntents).toHaveLength(1)
  })

  it('keeps provisional MFA sign-ins out of security_known_devices even when receipt persistence failed, preserves new-device alert, and reconciles on MFA completion', async () => {
    const { findOneWithDecryption } = await import('@open-mercato/shared/lib/encryption/find')
    const { SignInMfaReceipt } = await import('../../data/entities')
    const harness = createHarness()
    harness.knownDevices.set(`${tenantId}:${userId}:chrome|windows|desktop`, {
      id: 'legacy-device',
      tenantId,
      userId,
      deviceKey: 'chrome|windows|desktop',
      lastSeenAt: new Date('2026-01-01T00:00:00Z'),
    })
    ;(findOneWithDecryption as jest.Mock).mockImplementation(async (_em: unknown, entity: unknown, where: Record<string, unknown>) => {
      if (entity === SignInMfaReceipt) {
        return null
      }
      if (entity === KnownDevice) {
        return harness.knownDevices.get(`${where.tenantId}:${where.userId}:${where.deviceKey}`) ?? null
      }
      if (entity === SignInNotificationIntent) {
        return harness.persistedIntents.find((i) => i.sourceAttemptId === where.sourceAttemptId) ?? null
      }
      return null
    })

    const attemptId = '44444444-4444-4444-8444-444444444460'
    await harness.service.recordSignInAttempt({
      tenantId,
      organizationId: orgId,
      userId,
      attemptId,
      email: 'alice@example.test',
      result: 'success',
      reason: null,
      ip: '198.51.100.77',
      userAgent: chromeUa,
      deviceId: null,
      mfaPending: true,
      occurredAt: new Date(),
    })

    expect(harness.persistedAttempts[0]).toMatchObject({
      mfaStatus: 'pending',
      isNewDevice: true,
    })
    expect(harness.persistedIntents).toHaveLength(1)
    expect(harness.knownDevices.has(`${tenantId}:${userId}:chrome|windows|desktop`)).toBe(true)
    expect(harness.knownDevices.has(`${tenantId}:${userId}:tok:${deviceA}|chrome|windows|desktop`)).toBe(false)

    // Once MFA completes, reconcileVerifiedMfaDevice adopts the legacy device and updates the attempt idempotently
    await harness.service.reconcileVerifiedMfaDevice({
      tenantId,
      organizationId: orgId,
      userId,
      attemptId,
      userAgent: chromeUa,
      deviceId: deviceA,
    })

    expect(harness.knownDevices.has(`${tenantId}:${userId}:chrome|windows|desktop`)).toBe(false)
    expect(harness.knownDevices.get(`${tenantId}:${userId}:tok:${deviceA}|chrome|windows|desktop`)?.id).toBe('legacy-device')
    expect(harness.persistedAttempts[0]).toMatchObject({
      deviceKey: `tok:${deviceA}|chrome|windows|desktop`,
      mfaStatus: 'verified',
      isNewDevice: false,
    })
    expect(harness.persistedIntents).toHaveLength(1)
  })

  it.each([true, false])('reconciles an out-of-order MFA completion with alerts enabled=%s', async (notify) => {
    process.env.OM_SECURITY_SIGN_IN_NOTIFY_NEW_DEVICE = String(notify)
    const { findOneWithDecryption } = await import('@open-mercato/shared/lib/encryption/find')
    const { SignInMfaReceipt } = await import('../../data/entities')
    const harness = createHarness()
    harness.knownDevices.set(`${tenantId}:${userId}:tok:${deviceA}|chrome|windows|desktop`, {
      id: 'existing-device',
      tenantId,
      userId,
      deviceKey: `tok:${deviceA}|chrome|windows|desktop`,
      lastSeenAt: new Date('2026-01-01T00:00:00Z'),
    })
    ;(findOneWithDecryption as jest.Mock).mockImplementation(async (_em: unknown, entity: unknown, where: Record<string, unknown>) => {
      if (entity === SignInMfaReceipt) {
        return harness.receipts.get(String(where.sourceAttemptId)) ?? null
      }
      if (entity === KnownDevice) {
        return harness.knownDevices.get(`${where.tenantId}:${where.userId}:${where.deviceKey}`) ?? null
      }
      if (entity === SignInNotificationIntent) {
        return harness.persistedIntents.find((i) => i.sourceAttemptId === where.sourceAttemptId) ?? null
      }
      return null
    })

    const attemptId = '44444444-4444-4444-8444-444444444461'
    const completion = { tenantId, organizationId: orgId, userId, attemptId, userAgent: chromeUa, deviceId: deviceB }
    await expect(harness.service.reconcileVerifiedMfaDevice(completion)).resolves.toBe(deviceB)
    await expect(harness.service.reconcileVerifiedMfaDevice({ ...completion, deviceId: deviceA })).resolves.toBe(deviceB)
    expect(harness.knownDevices.has(`${tenantId}:${userId}:tok:${deviceB}|chrome|windows|desktop`)).toBe(true)
    expect(harness.persistedIntents).toHaveLength(notify ? 1 : 0)

    // Async auth.login.success arrives AFTER MFA verify
    await harness.service.recordSignInAttempt({
      tenantId,
      organizationId: orgId,
      userId,
      attemptId,
      email: 'alice@example.test',
      result: 'success',
      reason: null,
      ip: '198.51.100.77',
      userAgent: chromeUa,
      deviceId: null,
      mfaPending: true,
      occurredAt: new Date(),
    })

    expect(harness.persistedAttempts[0]).toMatchObject({
      mfaStatus: 'verified',
      isNewDevice: true,
      deviceKey: `tok:${deviceB}|chrome|windows|desktop`,
    })
    expect(harness.persistedIntents).toHaveLength(notify ? 1 : 0)
    expect(harness.knownDevices.has(`${tenantId}:${userId}:chrome|windows|desktop`)).toBe(false)
  })
})
