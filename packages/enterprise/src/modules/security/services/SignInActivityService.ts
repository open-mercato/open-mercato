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
  occurredAt: Date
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
      const encrypted = await this.tenantEncryptionService.encryptEntityPayload(
        'security:sign_in_attempt',
        { email: event.email, emailHash: null, ipAddress, ipHash: null, userAgent },
        tenantId,
        organizationId,
        { em },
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
      const deviceKey = deviceId ? `tok:${deviceId}|${uaFingerprint}` : uaFingerprint
      const device = result === 'success' && receipt?.status !== 'pending'
        ? await this.recordDevice(em, event, deviceKey, deviceId ? uaFingerprint : null)
        : null
      const isNewDevice = device?.isNew ?? false
      em.persist(em.create(SignInAttempt, {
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
        mfaStatus: result === 'success' ? receipt?.status ?? 'unknown' : null,
        occurredAt,
        createdAt: new Date(),
      }))

      if (device?.isNew && config.notifyNewDevice) {
        em.persist(em.create(SignInNotificationIntent, {
          ...key,
          organizationId,
          userId,
          knownDeviceId: device.id,
          status: 'pending',
          createdAt: new Date(),
        }))
      }
      await em.flush()
    })
  }

  private async recordDevice(em: EntityManager, event: SignInEvent, deviceKey: string, legacyDeviceKey: string | null) {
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
