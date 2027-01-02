import { decryptWithAesGcmStrict, encryptWithAesGcm } from '@open-mercato/shared/lib/encryption/aes'
import { readSecretEnv } from '@open-mercato/shared/lib/env/secretEnv'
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
  const key = readSecretEnv('QUEUE_PAYLOAD_ENCRYPTION_KEY')?.trim() || undefined
  const explicitMode = process.env.QUEUE_PAYLOAD_ENCRYPTION_MODE?.trim()
  const mode = explicitMode || (key ? 'write' : 'read-only')
  if (mode !== 'read-only' && mode !== 'write') {
    throw new Error('[internal] QUEUE_PAYLOAD_ENCRYPTION_MODE must be read-only or write')
  }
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
