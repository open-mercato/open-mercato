import { randomUUID } from 'node:crypto'
import { isIP } from 'node:net'
import type { EntityManager } from '@mikro-orm/postgresql'
import { isEncryptedPayloadShape } from '@open-mercato/shared/lib/encryption/aes'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { KnownDevice, SignInAttempt, SignInMfaReceipt, SignInNotificationIntent } from '../data/entities'
import type { SignInResult } from '../data/entities'
import { readSignInActivityConfig } from '../lib/sign-in-activity-config'
import { lockSignInAttempt, lockSignInDevice } from '../lib/sign-in-activity-locks'
import { parseUserAgent } from '../lib/user-agent'

export type SignInEvent = {
  tenantId: string
  organizationId: string | null
  userId: string
  attemptId: string
  email: string
  result: SignInResult
  reason: string | null
  ip: string | null
  userAgent: string | null
  deviceId?: string | null
  mfaPending?: boolean
  occurredAt: Date
}

export type VerifiedMfaDeviceInput = {
  tenantId: string
  organizationId: string | null
  userId: string
  attemptId: string | null
  userAgent: string | null
  deviceId: string
  occurredAt?: Date
}

export class SignInActivityService {
  constructor(
    private readonly em: EntityManager,
    private readonly tenantEncryptionService: TenantDataEncryptionService,
  ) {}

  async recordSignInAttempt(event: SignInEvent): Promise<void> {
    const config = readSignInActivityConfig()
    if (!config.enabled || event.occurredAt.getTime() < Date.now() - config.retentionMs) return

    const { tenantId, organizationId, userId, attemptId, result, occurredAt } = event
    const scope = { tenantId, organizationId }
    const key = { tenantId, sourceAttemptId: attemptId }
    await this.em.transactional(async (em) => {
      if (result === 'success') await lockSignInDevice(em, tenantId, userId)
      await lockSignInAttempt(em, tenantId, attemptId)

      const existing = await findOneWithDecryption(em, SignInAttempt, key, {
        fields: ['id', 'tenantId', 'organizationId', 'userId', 'result'],
      }, scope)
      if (existing) {
        if (existing.userId !== userId || (existing.organizationId ?? null) !== organizationId || existing.result !== result) {
          throw new Error('[internal] Conflicting identity for sign-in event')
        }
        return
      }

      const ipAddress = event.ip && isIP(event.ip) ? event.ip : null
      const userAgent = event.userAgent?.slice(0, 512) || null
      const parsedAgent = parseUserAgent(userAgent)
      const attemptRowId = randomUUID()
      const encrypted = await this.tenantEncryptionService.encryptEntityPayload(
        'security:sign_in_attempt',
        { id: attemptRowId, email: event.email, emailHash: null, ipAddress, ipHash: null, userAgent },
        tenantId,
        organizationId,
        { em, recordId: attemptRowId },
      )
      if (
        !isEncryptedPayloadShape(encrypted.email) || !isLookupHash(encrypted.emailHash)
        || (ipAddress && (!isEncryptedPayloadShape(encrypted.ipAddress) || !isLookupHash(encrypted.ipHash)))
        || (userAgent && (!isEncryptedPayloadShape(encrypted.userAgent) || encrypted.userAgent === userAgent))
      ) {
        throw new Error('[internal] Sign-in activity requires tenant encryption and a keyed lookup hash')
      }

      const receipt = result === 'success'
        ? await findOneWithDecryption(em, SignInMfaReceipt, { ...key, userId }, undefined, scope)
        : null
      const uaFingerprint = [parsedAgent.browserName ?? 'unknown', parsedAgent.osName ?? 'unknown', parsedAgent.deviceType]
        .join('|').toLowerCase()
      const deviceId = typeof event.deviceId === 'string' && /^[a-f0-9]{32}$/.test(event.deviceId) ? event.deviceId : null
      const deviceKey = receipt?.verifiedDevice?.deviceKey ?? (deviceId ? `tok:${deviceId}|${uaFingerprint}` : uaFingerprint)
      const mfaCompleted = receipt?.status === 'verified'
      const isProvisionalMfa = result === 'success'
        && ((event.mfaPending === true && !mfaCompleted) || receipt?.status === 'pending')

      let isNewDevice = false
      let notificationKnownDeviceId: string | null = null

      if (result === 'success') {
        if (isProvisionalMfa) {
          // Server-authoritative pending MFA: never insert or adopt into `security_known_devices`
          // before the second factor succeeds, while preserving read-only new-device alerting.
          const existingKnown = deviceId
            ? await findOneWithDecryption(em, KnownDevice, { tenantId, userId, deviceKey }, undefined, { tenantId })
            : null
          if (!existingKnown) {
            const hasBaseline = await em.count(KnownDevice, { tenantId, userId }) > 0
            if (hasBaseline) {
              isNewDevice = true
              notificationKnownDeviceId = attemptId
            }
          }
        } else if (mfaCompleted && (event.mfaPending === true || receipt?.verifiedDevice)) {
          isNewDevice = receipt?.verifiedDevice?.isNewDevice ?? false
        } else {
          const device = await this.recordDevice(em, event, deviceKey, deviceId ? uaFingerprint : null)
          isNewDevice = device?.isNew ?? false
          if (device?.isNew) notificationKnownDeviceId = device.id
        }
      }

      const resolvedMfaStatus = result === 'success'
        ? (receipt?.status ?? (event.mfaPending === true ? 'pending' : 'unknown'))
        : null

      em.persist(em.create(SignInAttempt, {
        id: attemptRowId,
        ...key,
        organizationId,
        userId,
        email: encrypted.email,
        emailHash: encrypted.emailHash,
        ipAddress: typeof encrypted.ipAddress === 'string' ? encrypted.ipAddress : null,
        ipHash: typeof encrypted.ipHash === 'string' ? encrypted.ipHash : null,
        userAgent: typeof encrypted.userAgent === 'string' ? encrypted.userAgent : null,
        result,
        reason: event.reason,
        browserName: parsedAgent.browserName,
        browserMajor: parsedAgent.browserVersion,
        osName: parsedAgent.osName,
        deviceType: parsedAgent.deviceType,
        deviceKey,
        isNewDevice,
        mfaStatus: resolvedMfaStatus,
        occurredAt,
        createdAt: new Date(),
      }))

      if (notificationKnownDeviceId && config.notifyNewDevice) {
        em.persist(em.create(SignInNotificationIntent, {
          ...key,
          organizationId,
          userId,
          knownDeviceId: notificationKnownDeviceId,
          status: 'pending',
          createdAt: new Date(),
        }))
      }
      await em.flush()
    })
  }

  /**
   * Idempotently register/adopt a verified device after MFA completion and reconcile any
   * recorded attempt row, independent of whether `auth.login.success` landed first.
   */
  async reconcileVerifiedMfaDevice(input: VerifiedMfaDeviceInput): Promise<string | null> {
    const config = readSignInActivityConfig()
    if (!config.enabled || !/^[a-f0-9]{32}$/.test(input.deviceId)) return null

    const { tenantId, organizationId, userId, attemptId } = input
    const occurredAt = input.occurredAt ?? new Date()
    const userAgent = input.userAgent?.slice(0, 512) || null
    const parsedAgent = parseUserAgent(userAgent)
    const uaFingerprint = [parsedAgent.browserName ?? 'unknown', parsedAgent.osName ?? 'unknown', parsedAgent.deviceType]
      .join('|').toLowerCase()
    const deviceKey = `tok:${input.deviceId}|${uaFingerprint}`

    return this.em.transactional(async (em) => {
      await lockSignInDevice(em, tenantId, userId)
      if (attemptId) {
        await lockSignInAttempt(em, tenantId, attemptId)
        const receipt = await findOneWithDecryption(
          em,
          SignInMfaReceipt,
          { tenantId, userId, sourceAttemptId: attemptId },
          { refresh: true },
          { tenantId, organizationId },
        )
        if (receipt?.verifiedDevice) return receipt.verifiedDevice.deviceId
      }

      const device = await this.recordDevice(
        em,
        { tenantId, userId, occurredAt },
        deviceKey,
        uaFingerprint,
      )
      const isNewDevice = device?.isNew ?? false

      if (attemptId) {
        const receipts = await em.execute<Array<{ id: string }>>(
          `insert into security_sign_in_mfa_receipts
             (tenant_id, user_id, source_attempt_id, status, verified_at, verified_device, created_at)
           values (?, ?, ?, 'verified', ?, ?::jsonb, now())
           on conflict (tenant_id, source_attempt_id) do update
           set status = 'verified',
               verified_at = coalesce(security_sign_in_mfa_receipts.verified_at, excluded.verified_at),
               verified_device = excluded.verified_device
           where security_sign_in_mfa_receipts.user_id = excluded.user_id
           returning id`,
          [tenantId, userId, attemptId, occurredAt, JSON.stringify({ deviceId: input.deviceId, deviceKey, isNewDevice })],
        )
        if (!receipts.length) throw new Error('[internal] Conflicting verified MFA device identity')
        await em.execute(
          `update security_sign_in_attempts
           set device_key = ?, mfa_status = 'verified', is_new_device = ?
           where tenant_id = ? and source_attempt_id = ? and user_id = ? and result = 'success'`,
          [deviceKey, isNewDevice, tenantId, attemptId, userId],
        )
        if (device?.isNew && config.notifyNewDevice) {
          const existingIntent = await findOneWithDecryption(
            em,
            SignInNotificationIntent,
            { tenantId, sourceAttemptId: attemptId, userId },
            undefined,
            { tenantId, organizationId },
          )
          if (!existingIntent) {
            em.persist(em.create(SignInNotificationIntent, {
              tenantId,
              sourceAttemptId: attemptId,
              organizationId,
              userId,
              knownDeviceId: device.id,
              status: 'pending',
              createdAt: new Date(),
            }))
          }
        }
      }

      await em.flush()
      return input.deviceId
    })
  }

  private async recordDevice(
    em: EntityManager,
    event: Pick<SignInEvent, 'tenantId' | 'userId' | 'occurredAt'>,
    deviceKey: string,
    legacyDeviceKey: string | null,
  ) {
    const { tenantId, userId, occurredAt } = event
    const existing = await findOneWithDecryption(em, KnownDevice, {
      tenantId, userId, deviceKey,
    }, undefined, { tenantId })
    if (existing) {
      if (occurredAt > existing.lastSeenAt) existing.lastSeenAt = occurredAt
      return { id: existing.id, isNew: false }
    }

    if (legacyDeviceKey) {
      const adopted = await em.execute<{ id: string }[]>(
        `update security_known_devices
         set device_key = ?, last_seen_at = greatest(last_seen_at, ?)
         where tenant_id = ? and user_id = ? and device_key = ?
         returning id`,
        [deviceKey, occurredAt, tenantId, userId, legacyDeviceKey],
      )
      if (adopted[0]) return { id: adopted[0].id, isNew: false }
    }

    const hasBaseline = await em.count(KnownDevice, { tenantId, userId }) > 0
    const inserted = await em.execute<{ id: string }[]>(
      `insert into security_known_devices (tenant_id, user_id, device_key, first_seen_at, last_seen_at)
       values (?, ?, ?, ?, ?) on conflict (tenant_id, user_id, device_key) do nothing returning id`,
      [tenantId, userId, deviceKey, occurredAt, occurredAt],
    )
    const device = inserted[0]
    return device ? { id: device.id, isNew: hasBaseline } : null
  }
}

function isLookupHash(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith('v2:')
}
