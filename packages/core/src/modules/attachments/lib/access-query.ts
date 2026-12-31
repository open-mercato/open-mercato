import { primeAttachmentParentFeatures } from './parent-entity-access'
import { indexAttachmentPartitions, resolveAttachmentPartition } from './partitionScope'
import { ensureAttachmentPartitionProtection } from './access-protection'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import type { AttachmentPartition, Attachment } from '../data/entities'
import { attachmentAccessRequirementsSchema } from '../data/validators'
import { getAttachmentAccessRegistry } from './access-registry'
import { evaluateAttachmentAccess, type AttachmentAccessContext } from './access-runner'
import type { AttachmentAccessAction, AttachmentAccessRecord } from './access-types'
import { CrudHttpError, isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { attachmentAccessErrorBody, throwAttachmentAccessError } from './access-errors'
import { assertAttachmentStoragePartitionExists } from './drivers/storageValidation'
import { readAttachmentMetadata } from './metadata'

export function requiresAttachmentAccessScan(partitions: readonly AttachmentPartition[]): boolean {
  const registry = getAttachmentAccessRegistry()
  return registry.invalid || registry.resolvers.length > 0 || registry.protectedTargets.length > 0
    || partitions.some((partition) => {
      const parsed = attachmentAccessRequirementsSchema.safeParse(partition.accessResolverRequirements ?? [])
      return !parsed.success || parsed.data.length > 0
    })
}

export async function assertAttachmentOwnerAccess(input: {
  em: EntityManager
  context: AttachmentAccessContext
  auth: NonNullable<AuthContext>
  attachment: AttachmentAccessRecord
  action: AttachmentAccessAction
  commitBoundary?: boolean
  requireAllParentEntities?: boolean
  persistProtection?: boolean
  reportMissingStoragePartition?: boolean
}): Promise<void> {
  const partition = await resolveAttachmentPartition(input.em, input.attachment.partitionCode, input.attachment, { decrypt: true })
  if (!partition) {
    if (input.action === 'delete' || input.reportMissingStoragePartition) assertAttachmentStoragePartitionExists(false)
    await throwAttachmentAccessError(404)
  }
  if (input.persistProtection) await ensureAttachmentPartitionProtection(input.em, partition!)
  const result = await evaluateAttachmentAccess({ ...input, partition: partition!, requireAuthForPublic: true, requireParentEntityAccess: true })
  if (!result.ok) await throwAttachmentAccessError(result.status)
}

export async function scanAuthorizedAttachments(input: {
  auth: NonNullable<AuthContext>
  context: AttachmentAccessContext
  partitions: readonly AttachmentPartition[]
  loadBatch(offset: number, limit: number): Promise<Attachment[]>
  offset?: number
  limit?: number
  collectTags?: boolean
  deadline?: number
}): Promise<{ records: Attachment[]; total: number; tags: string[] }> {
  const deadline = input.deadline ?? Date.now() + 15_000
  const timeoutBody = await attachmentAccessErrorBody(504)
  if (Date.now() >= deadline) throw new CrudHttpError(504, timeoutBody)
  let timer: ReturnType<typeof setTimeout> | undefined
  let timedOut = false
  const emptyResult = { records: [] as Attachment[], total: 0, tags: [] as string[] }
  const scan = async () => {
    const partitions = indexAttachmentPartitions(input.partitions)
    const records: Attachment[] = []
    const tags = new Set<string>()
    let total = 0
    for (let batchOffset = 0; ; batchOffset += 100) {
      if (timedOut) return emptyResult
      if (Date.now() >= deadline) await throwAttachmentAccessError(504)
      const batch = await input.loadBatch(batchOffset, 100)
      if (timedOut) return emptyResult
      if (input.context.parentFeatureCache) {
        await primeAttachmentParentFeatures(input.context.container, batch, input.context.parentFeatureCache, 'view')
      }
      if (timedOut) return emptyResult
      for (const attachment of batch) {
        if (timedOut) return emptyResult
        if (Date.now() >= deadline) await throwAttachmentAccessError(504)
        const partition = partitions(attachment.partitionCode, attachment)
        if (!partition) continue
        const access = await evaluateAttachmentAccess({
          auth: input.auth, attachment, partition, action: 'metadata', context: input.context,
          requireAuthForPublic: true, requireParentEntityAccess: true,
        })
        if (timedOut) return emptyResult
        if (Date.now() >= deadline || (!access.ok && access.status === 504)) await throwAttachmentAccessError(504)
        if (!access.ok) continue
        if (input.collectTags) for (const tag of readAttachmentMetadata(attachment.storageMetadata).tags ?? []) tags.add(tag)
        if (total >= (input.offset ?? 0) && (input.limit === undefined || records.length < input.limit)) records.push(attachment)
        total += 1
      }
      if (batch.length < 100) break
    }
    return { records, total, tags: [...tags].sort((left, right) => left < right ? -1 : left > right ? 1 : 0) }
  }
  const scanPromise = scan()
  // Observe late rejections from an orphaned scan after the timeout wins Promise.race;
  // errors thrown before timeout propagate through Promise.race directly.
  scanPromise.catch((error) => {
    if (!timedOut || isCrudHttpError(error)) return
    getTelemetryRuntime()?.reportError(
      new Error('[internal] Attachment access scan failed after timeout'),
      {
        module: 'attachments',
        code: 'attachments.access_scan_late_error',
      },
    )
  })
  try {
    return await Promise.race([scanPromise, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        timedOut = true
        reject(new CrudHttpError(504, timeoutBody))
      }, Math.max(1, deadline - Date.now()))
    })])
  } finally {
    if (timer) clearTimeout(timer)
  }
}
