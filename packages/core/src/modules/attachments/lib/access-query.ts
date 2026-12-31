import { primeAttachmentParentFeatures } from './parent-entity-access'
import { attachmentPartitionVisibility, indexAttachmentPartitions, resolveAttachmentPartition } from './partitionScope'
import { ensureAttachmentPartitionProtection } from './access-protection'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { AttachmentPartition, type Attachment } from '../data/entities'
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

export type AttachmentOwnerAccessInput = {
  em: EntityManager
  context: AttachmentAccessContext
  auth: NonNullable<AuthContext>
  attachment: AttachmentAccessRecord
  action: AttachmentAccessAction
  persistProtection?: boolean
  /**
   * True only for the recheck performed inside the attachment's own write
   * transaction, right before the row is flushed. Lets a resolver that owns
   * a locking protocol for its aggregate (e.g. Documents' pessimistic write
   * lock on archive/share mutations) take the same lock on `input.em` here,
   * so this recheck is serialized against those mutations instead of racing
   * them with a plain read (#8975).
   */
  commitBoundary?: boolean
  reportMissingStoragePartition?: boolean
  requireProtected?: boolean
  requireParentEntityAccess?: boolean
  requireAllParentEntities?: boolean
}

export type AttachmentOwnerAccessRequest = Pick<
  AttachmentOwnerAccessInput,
  'attachment' | 'action' | 'persistProtection' | 'reportMissingStoragePartition' | 'requireProtected' | 'requireParentEntityAccess'
>

async function assertOwnerAccessWithPartition(
  input: AttachmentOwnerAccessInput,
  partition: AttachmentPartition | null,
): Promise<void> {
  if (!partition) {
    if (input.action === 'delete' || input.reportMissingStoragePartition) assertAttachmentStoragePartitionExists(false)
    await throwAttachmentAccessError(404)
  }
  if (input.persistProtection) await ensureAttachmentPartitionProtection(input.em, partition!)
  const requireParentEntityAccess = input.requireParentEntityAccess ?? !input.requireProtected
  const result = await evaluateAttachmentAccess({
    ...input,
    partition: partition!,
    requireAuthForPublic: true,
    requireParentEntityAccess,
  })
  if (!result.ok) await throwAttachmentAccessError(result.status)
  if (input.requireProtected && !result.protected) await throwAttachmentAccessError(403)
}

export async function assertAttachmentOwnerAccess(input: AttachmentOwnerAccessInput): Promise<void> {
  const partition = await resolveAttachmentPartition(input.em, input.attachment.partitionCode, input.attachment, { decrypt: true })
  await assertOwnerAccessWithPartition(input, partition)
}

export async function assertAttachmentOwnersAccess(input: {
  em: EntityManager
  context: AttachmentAccessContext
  auth: NonNullable<AuthContext>
  requests: ReadonlyArray<AttachmentOwnerAccessRequest>
}): Promise<void> {
  const scopes = new Map<string, AttachmentOwnerAccessRequest[]>()
  for (const request of input.requests) {
    const key = JSON.stringify([request.attachment.tenantId ?? null, request.attachment.organizationId ?? null])
    const bucket = scopes.get(key) ?? []
    bucket.push(request)
    scopes.set(key, bucket)
  }
  for (const requests of scopes.values()) {
    const first = requests[0].attachment
    const scope = { tenantId: first.tenantId ?? null, organizationId: first.organizationId ?? null }
    const codes = [...new Set(requests.map((request) => request.attachment.partitionCode))]
    const partitions = await findWithDecryption(
      input.em,
      AttachmentPartition,
      { code: { $in: codes }, ...attachmentPartitionVisibility(scope) },
      undefined,
      scope,
    )
    const resolvePartition = indexAttachmentPartitions(partitions)
    for (const request of requests) {
      const partition = resolvePartition(request.attachment.partitionCode, scope) ?? null
      await assertOwnerAccessWithPartition(
        {
          em: input.em,
          context: input.context,
          auth: input.auth,
          ...request,
        },
        partition,
      )
    }
  }
}

export async function scanAuthorizedAttachments(input: {
  auth: NonNullable<AuthContext>
  context: AttachmentAccessContext
  partitions: readonly AttachmentPartition[]
  loadBatch(offset: number, limit: number): Promise<Attachment[]>
  resolveAuthForAttachment?: (attachment: Attachment) => NonNullable<AuthContext>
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
        const rowAuth = input.resolveAuthForAttachment ? input.resolveAuthForAttachment(attachment) : input.auth
        const access = await evaluateAttachmentAccess({
          auth: rowAuth, attachment, partition, action: 'metadata', context: input.context,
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
