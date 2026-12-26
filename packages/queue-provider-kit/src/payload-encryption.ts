import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { resolve as resolvePath } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'
import { decryptWithAesGcmStrict, encryptWithAesGcm } from '@open-mercato/shared/lib/encryption/aes'
import type { QueuedJob } from './types'

type StoredScope = {
  tenantId?: string
  organizationId?: string | null | false
  jobType?: string
}

export type StoredPayload<T> =
  | { payload: T; sealedPayload?: never }
  | { payload: StoredScope; sealedPayload: string }

export type StoredQueueJob<T> = Omit<QueuedJob<T>, 'payload'> & StoredPayload<T>

export class QueuePayloadOpenError extends Error {}

export const QUEUE_PAYLOAD_OPEN_RETRY_DELAY_MS = 30_000

function readScope(payload: unknown): StoredScope {
  if (!payload || typeof payload !== 'object') return {}
  const { tenantId, organizationId, jobType } = payload as Record<string, unknown>
  const storedOrganizationId = typeof organizationId === 'string' || organizationId === null || organizationId === undefined
    ? organizationId
    : false
  return {
    ...(typeof tenantId === 'string' ? { tenantId } : {}),
    ...(storedOrganizationId !== undefined ? { organizationId: storedOrganizationId } : {}),
    ...(typeof jobType === 'string' ? { jobType } : {}),
  }
}

export function createQueuePayloadCodec<T>() {
  const mode = process.env.QUEUE_PAYLOAD_ENCRYPTION_MODE ?? 'read-only'
  if (mode !== 'read-only' && mode !== 'write') {
    throw new Error('[internal] QUEUE_PAYLOAD_ENCRYPTION_MODE must be read-only or write')
  }
  const key = process.env.QUEUE_PAYLOAD_ENCRYPTION_KEY?.trim() || undefined
  if (key) {
    const bytes = Buffer.from(key, 'base64')
    if (bytes.length !== 32 || bytes.toString('base64') !== key) {
      throw new Error('[internal] QUEUE_PAYLOAD_ENCRYPTION_KEY must be a base64-encoded 32-byte key')
    }
  } else if (mode === 'write') {
    throw new Error('[internal] QUEUE_PAYLOAD_ENCRYPTION_KEY is required in write mode')
  }

  function store(data: T): StoredPayload<T> {
    if (mode === 'read-only' || !key) return { payload: data }
    const serialized = JSON.stringify({ payload: data })
    const { payload } = JSON.parse(serialized) as { payload?: unknown }
    return { payload: readScope(payload), sealedPayload: encryptWithAesGcm(serialized, key).raw }
  }

  function open(job: StoredQueueJob<T>): QueuedJob<T> {
    if (job.sealedPayload === undefined) return job
    if (!key) throw new QueuePayloadOpenError('[internal] QUEUE_PAYLOAD_ENCRYPTION_KEY is required to open sealed jobs')
    const { sealedPayload, ...jobFields } = job
    try {
      const { payload } = JSON.parse(decryptWithAesGcmStrict(sealedPayload, key)) as { payload: T }
      return { ...jobFields, payload }
    } catch {
      throw new QueuePayloadOpenError('[internal] Unable to open sealed queue payload')
    }
  }

  return { store, open }
}

export type QueueBinding = { queue: string; id: string; provider: string }
export interface QueueProtection {
  readonly version: 1
  readonly mode: 'write' | 'off' | 'compatibility'
  seal(binding: QueueBinding, payload: unknown): Promise<{ payload: StoredScope; sealedPayload: string }>
  open(binding: QueueBinding, scope: StoredScope, record: string): Promise<unknown>
  admit<R>(baseDir: string, operation: () => Promise<R>): Promise<R>
}

const slot = Symbol.for('open-mercato.queue.protection.v1')
const host = globalThis as typeof globalThis & { [slot]?: Promise<QueueProtection> }

export function registerQueueProtection(protection: QueueProtection): void {
  if (host[slot] || protection.version !== 1) throw new Error('[internal] QUEUE_PROTECTION_REGISTRATION')
  host[slot] = Promise.resolve(Object.freeze(protection))
}

export async function queueProtection(): Promise<QueueProtection | undefined> {
  if (!host[slot] && parseBooleanWithDefault(process.env.OM_ENABLE_ENTERPRISE_MODULES, false)) {
    host[slot] = Promise.resolve().then(async () => {
      const resolve = createRequire(resolvePath(process.cwd(), 'package.json'))
      const entry = resolve.resolve('@open-mercato/enterprise-queue-encryption')
      const extension = await import(/* webpackIgnore: true */ pathToFileURL(entry).href)
      const policy: QueueProtection = extension.createConfiguredProtection()
      if (policy.version !== 1) throw new Error()
      return Object.freeze(policy)
    }).catch(() => { throw new Error('[internal] QUEUE_PROTECTION_NOT_READY') })
  }
  return host[slot]
}

export function protectedCoalesceKey<T>(key: string | undefined, stored: StoredPayload<T>): string | undefined {
  if (!key || !stored.sealedPayload?.startsWith('omq:')) return key
  const scope = stored.payload as StoredScope
  return createHash('sha256').update(JSON.stringify([scope.tenantId, scope.organizationId, key])).digest('hex')
}

export function createHostCodec<T>(queue: string, provider: string) {
  const legacy = createQueuePayloadCodec<T>()
  return {
    async store(data: T, id: string): Promise<StoredPayload<T>> {
      const policy = await queueProtection()
      if (policy?.mode === 'write') return policy.seal({ queue, provider, id }, data)
      return legacy.store(data)
    },
    async open(job: StoredQueueJob<T>): Promise<QueuedJob<T>> {
      try {
        const policy = await queueProtection()
        if (job.sealedPayload?.startsWith('omq:')) {
          if (!policy) throw new Error()
          const { sealedPayload, payload, ...fields } = job
          const data = await policy.open({ queue, provider, id: job.id }, payload as StoredScope, sealedPayload)
          return { ...fields, payload: data as T }
        }
        if (policy?.mode === 'write') throw new Error()
        return legacy.open(job)
      } catch {
        throw new QueuePayloadOpenError('[internal] Unable to open protected queue payload')
      }
    },
    async admit<R>(baseDir: string, operation: () => Promise<R>): Promise<R> {
      const policy = await queueProtection()
      return policy ? policy.admit(baseDir, operation) : operation()
    },
  }
}
