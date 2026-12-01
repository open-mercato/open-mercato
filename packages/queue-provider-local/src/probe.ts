import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { emptyProbe, failedProbe, type QueuePendingProbeOptions, type QueuePendingProbeResult } from '@open-mercato/queue-provider-kit/default-provider'
import { resolveLocalQueueBaseDir } from './base-dir'

export async function probeLocalQueue(
  queueName: string,
  options?: QueuePendingProbeOptions,
): Promise<QueuePendingProbeResult> {
  const baseDir = resolveLocalQueueBaseDir(options?.baseDir)
  const queueFile = path.join(baseDir, queueName, 'queue.json')

  let raw: string
  try {
    raw = await readFile(queueFile, 'utf8')
  } catch (err) {
    const fsErr = err as NodeJS.ErrnoException
    if (fsErr?.code === 'ENOENT') {
      return emptyProbe(queueName, 'local')
    }
    return failedProbe(queueName, 'local', err)
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (err) {
    return failedProbe(queueName, 'local', err)
  }

  if (!Array.isArray(parsed)) {
    return emptyProbe(queueName, 'local')
  }

  const now = Date.now()
  let ready = 0
  let delayedFuture = 0

  for (const entry of parsed) {
    if (!entry || typeof entry !== 'object') continue
    const availableAt = (entry as { availableAt?: unknown }).availableAt
    if (typeof availableAt !== 'string' || availableAt.length === 0) {
      ready++
      continue
    }
    const ts = Date.parse(availableAt)
    if (!Number.isFinite(ts) || ts <= now) {
      ready++
    } else {
      delayedFuture++
    }
  }

  return { queueName, strategy: 'local', ready, delayedFuture, active: 0, error: false }
}
