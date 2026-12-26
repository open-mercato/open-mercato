import { hkdfSync, randomBytes } from 'node:crypto'
import type { QueueBinding, QueueProtection } from '@open-mercato/queue-provider-kit/payload-encryption'
import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'
import { resolveDeclaredDatabaseJobContext } from '@open-mercato/shared/lib/db/declarations'
import { resolveCurrentDatabaseExecutionContext } from '@open-mercato/shared/lib/db/runtime'
import { encryptWithAesGcm, decryptWithAesGcmStrict } from '@open-mercato/shared/lib/encryption/aes'
import { isTenantDataEncryptionEnabled } from '@open-mercato/shared/lib/encryption/toggles'
import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { admitLocal } from './rotation'
export { withQueueRotation } from './rotation'

type Keys = Pick<TenantDataEncryptionService, 'requireWriteDek' | 'getReadDeks' | 'getCurrentReadDek'>
type Scope = { tenantId: string; organizationId: string | null }
const providers = new Set(['local', 'bullmq', ...['rabbitmq', 'sqs', 'azure-storage', 'gcp-pubsub', 'kafka']
  .map(name => '@open-mercato/enterprise-queue-' + name)])
const limit = 8 * 1024 * 1024
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/

function reject(): never { throw new Error('[internal] QUEUE_PROTECTION_UNAVAILABLE') }

async function resolveScope(queue: string, payload: unknown, producer: boolean): Promise<Scope> {
  const declaration = await resolveDeclaredDatabaseJobContext({ queue, payload, workerIds: [] })
  const current = producer ? await resolveCurrentDatabaseExecutionContext() : undefined
  type Identity = { tenantId?: unknown; organizationId?: unknown }
  const fields = payload as Identity & { scope?: Identity; options?: Identity; payload?: Identity }
  const claims = [fields, fields?.scope, ...(queue === 'events' ? [fields?.options, fields?.payload] : [])]
  const organizationId = claims.find(item => item?.organizationId != null)?.organizationId ?? null
  if (claims.some(item => item?.organizationId != null && item.organizationId !== organizationId)) reject()
  if (declaration.kind === 'maintenance' && claims.every(item => item?.tenantId == null)
    && organizationId === null && !current?.tenantId) {
    return { tenantId: 'system:queue', organizationId: null }
  }
  if (declaration.kind !== 'tenant' || !uuid.test(declaration.tenantId)
    || claims.some(item => item?.tenantId != null && item.tenantId !== declaration.tenantId)
    || (current && current.kind === 'identity' && !current.tenantId)
    || (current?.tenantId && current.tenantId !== declaration.tenantId)
    || (organizationId !== null && (typeof organizationId !== 'string' || !uuid.test(organizationId)))) reject()
  return { tenantId: declaration.tenantId, organizationId }
}

function derive(key: string, salt: Buffer, binding: QueueBinding, scope: Scope) {
  const bytes = Buffer.from(key, 'base64')
  if (bytes.length !== 32 || bytes.toString('base64') !== key) reject()
  const info = JSON.stringify(['open-mercato:queue:v1', binding.provider, binding.queue, binding.id, scope.tenantId, scope.organizationId])
  return Buffer.from(hkdfSync('sha256', bytes, salt, info, 32)).toString('base64')
}

export function createProtection(keys: () => Promise<Keys>, scopeFor = resolveScope): QueueProtection {
  const mode = process.env.OM_ENTERPRISE_QUEUE_ENCRYPTION_MODE ?? (isTenantDataEncryptionEnabled() ? 'write' : 'off')
  if (!parseBooleanWithDefault(process.env.OM_ENABLE_ENTERPRISE_MODULES, false)
    || (process.env.NODE_ENV === 'production' && !parseBooleanWithDefault(process.env.OM_ENTERPRISE_COMMERCIAL_RIGHTS_ATTESTED, false))
    || (mode !== 'write' && mode !== 'compatibility' && mode !== 'off')
    || (mode === 'write' && !isTenantDataEncryptionEnabled())) reject()
  return {
    version: 1, mode, admit: admitLocal,
    async seal(binding, data) {
      try {
        if (!providers.has(binding.provider) || mode !== 'write') reject()
        const serialized = JSON.stringify(data)
        if (!serialized || Buffer.byteLength(serialized) > limit) reject()
        const scope = await scopeFor(binding.queue, JSON.parse(serialized), true)
        const dek = await (await keys()).requireWriteDek(scope.tenantId, { createIfMissing: false, secret: true })
        if (!dek || dek.tenantId !== scope.tenantId) reject()
        const salt = randomBytes(32)
        const encrypted = encryptWithAesGcm(serialized, derive(dek.key, salt, binding, scope))
        const sealedPayload = 'omq:1:' + salt.toString('base64') + ':' + encrypted.raw
        if (Buffer.byteLength(sealedPayload) > limit) reject()
        return { payload: scope, sealedPayload }
      } catch { return reject() }
    },
    async open(binding, hint, record) {
      try {
        if (!providers.has(binding.provider) || record.length > limit || !record.startsWith('omq:1:') || record[50] !== ':') reject()
        const salt = Buffer.from(record.slice(6, 50), 'base64')
        if (salt.length !== 32 || salt.toString('base64') !== record.slice(6, 50)) reject()
        const { tenantId, organizationId } = hint
        if (!tenantId || (tenantId !== 'system:queue' && !uuid.test(tenantId))
          || (organizationId !== null && typeof organizationId !== 'string')) reject()
        const service = await keys()
        const attempt = async (dek: { tenantId: string; key: string }) => {
          if (dek.tenantId !== tenantId) reject()
          const key = derive(dek.key, salt, binding, { tenantId, organizationId })
          let plaintext: string
          try { plaintext = decryptWithAesGcmStrict(record.slice(51), key) } catch { return undefined }
          const data = JSON.parse(plaintext)
          const verified = await scopeFor(binding.queue, data, false)
          if (verified.tenantId !== tenantId || verified.organizationId !== organizationId) reject()
          return data
        }
        const current = await service.getCurrentReadDek(tenantId)
        if (current) {
          const value = await attempt(current)
          if (value !== undefined) return value
        }
        for (const dek of (await service.getReadDeks(tenantId)).slice(0, 8)) {
          if (dek.key === current?.key) continue
          const value = await attempt(dek)
          if (value !== undefined) return value
        }
        return reject()
      } catch { return reject() }
    },
  }
}

async function resolveKeys() {
  const { prepareKmsDriver } = await import('@open-mercato/shared/lib/encryption/kms-driver')
  await prepareKmsDriver()
  const { getOrm } = await import('@open-mercato/shared/lib/db/mikro')
  const { createKmsService } = await import('@open-mercato/shared/lib/encryption/kms')
  const { TenantDataEncryptionService } = await import('@open-mercato/shared/lib/encryption/tenantDataEncryptionService')
  return new TenantDataEncryptionService((await getOrm()).em, { kms: createKmsService(), defaultEncryptionMaps: [] })
}

export function createConfiguredProtection() {
  let pending: Promise<Keys> | undefined
  return createProtection(() => pending ??= resolveKeys().catch(() => {
    pending = undefined
    return reject()
  }))
}
