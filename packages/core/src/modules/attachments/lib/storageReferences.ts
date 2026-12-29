import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import { findWithDecryption, type DecryptionScope } from '@open-mercato/shared/lib/encryption/find'
import { Attachment } from '../data/entities'
import { enqueuePurgedSectionSearchDelete, purgeDocumentStructure } from './documentStructure/purge'

type AttachmentStorageReferenceRow = {
  id: string
  partition_code: string
  storage_path: string
}

type AttachmentStorageReferenceDatabase = {
  attachments: AttachmentStorageReferenceRow
}

export type AttachmentStorageReference = Pick<Attachment, 'id' | 'partitionCode' | 'storagePath'>

export type AttachmentRecordRemoval = {
  removed: boolean
  releaseStorage: boolean
}

function selectAttachmentStorageReferences(
  em: EntityManager,
  reference: Pick<AttachmentStorageReference, 'partitionCode' | 'storagePath'>,
) {
  return em
    .getKysely<AttachmentStorageReferenceDatabase>()
    .selectFrom('attachments')
    .select('id')
    .where('partition_code', '=', reference.partitionCode)
    .where('storage_path', '=', reference.storagePath)
    .orderBy('id')
}

/** Locks the visible rows sharing a stored object until the surrounding transaction ends. */
export async function lockAttachmentStorageReferences(
  em: EntityManager,
  reference: Pick<AttachmentStorageReference, 'partitionCode' | 'storagePath'>,
): Promise<string[]> {
  const rows = await selectAttachmentStorageReferences(em, reference).forUpdate().execute()
  return rows.map((row) => String(row.id))
}

/**
 * Returns refreshed, scoped sources whose stored objects are locked. The caller
 * must persist the new references in the same transaction.
 */
export async function refreshAttachmentCopySources(
  em: EntityManager,
  candidates: readonly AttachmentStorageReference[],
  filter: FilterQuery<Attachment>,
  scope: DecryptionScope,
): Promise<Attachment[]> {
  if (candidates.length === 0) return []
  const snapshots = candidates.map(({ id, partitionCode, storagePath }) => ({ id, partitionCode, storagePath }))
  const references = [...new Map(snapshots.map((source) => [
    JSON.stringify([source.partitionCode, source.storagePath]), source,
  ])).values()]
  const rows = references.length === 1
    ? await selectAttachmentStorageReferences(em, references[0]).forUpdate().execute()
    : await em.getKysely<AttachmentStorageReferenceDatabase>()
      .selectFrom('attachments')
      .select('id')
      .where((expression) => expression.or(references.map(({ partitionCode, storagePath }) =>
        expression.and({ partition_code: partitionCode, storage_path: storagePath }),
      )))
      .orderBy('id')
      .forUpdate()
      .execute()
  const lockedIds = new Set(rows.map((row) => row.id))
  const lockedCandidates = new Map(snapshots.filter(({ id }) => lockedIds.has(id)).map((source) => [source.id, source]))
  if (lockedCandidates.size === 0) return []

  const sources = await findWithDecryption(
    em, Attachment, { $and: [filter, { id: { $in: [...lockedCandidates.keys()] } }] }, { refresh: true }, scope,
  )
  const sourcesById = new Map(sources.map((source) => [source.id, source]))
  const refreshed = new Map<string, Attachment>()
  for (const { id } of candidates) {
    const candidate = lockedCandidates.get(id)
    const source = sourcesById.get(id)
    if (candidate && source?.partitionCode === candidate.partitionCode && source.storagePath === candidate.storagePath) {
      refreshed.set(id, source)
    }
  }
  return [...refreshed.values()]
}

/**
 * Returns the ids of every attachment row that points at the same stored object, without locking.
 *
 * For the deprecated `releaseScoped(…, { flush: false })` call made outside a transaction, where
 * no lock could be held until commit: concurrent deletions of rows sharing the object are not
 * serialized, so when they race the object is kept rather than deleted. Also for
 * `releaseOwnedScoped`, which has already locked the row (and its known siblings) and only needs a
 * fresh read to see a sibling committed after that lock.
 */
export async function listAttachmentStorageReferences(
  em: EntityManager,
  reference: Pick<AttachmentStorageReference, 'partitionCode' | 'storagePath'>,
): Promise<string[]> {
  const rows = await selectAttachmentStorageReferences(em, reference).execute()
  return rows.map((row) => String(row.id))
}

export function resolveAttachmentStorageRelease(
  referenceIds: readonly string[],
  attachmentId: string,
): AttachmentRecordRemoval {
  if (!referenceIds.includes(attachmentId)) return { removed: false, releaseStorage: false }
  return { removed: true, releaseStorage: referenceIds.length === 1 }
}

/**
 * Locks the removal candidate before deciding if its object can be released.
 * Under READ COMMITTED, a second statement sees copies committed while the
 * FOR UPDATE statement was waiting on its original snapshot.
 */
export async function lockAttachmentStorageForRemoval(
  em: EntityManager,
  reference: AttachmentStorageReference,
): Promise<AttachmentRecordRemoval> {
  const lockedIds = await lockAttachmentStorageReferences(em, reference)
  const removal = resolveAttachmentStorageRelease(lockedIds, reference.id)
  if (!removal.releaseStorage) return removal
  const referenceIds = await listAttachmentStorageReferences(em, reference)
  return { removed: true, releaseStorage: !referenceIds.some((id) => id !== reference.id) }
}

/**
 * Removes an attachment row and reports whether its stored object may be deleted afterwards.
 *
 * Runs and commits its own transaction, so it refuses an entity manager that is already inside one.
 * Provider bytes must only be deleted after this resolves with `releaseStorage: true`; any other
 * attachment row still referencing the same object keeps it alive. `removed: false` means a
 * concurrent request already deleted the row. When the row is removed, its document structure
 * (extractions and sections) is purged in the same transaction, so every delete path drops it;
 * the search records of its indexed sections are queued for deletion only after commit.
 * `beforeLock` runs inside the same transaction before locking attachment storage rows, allowing
 * callers that must enforce an outer-parent lock hierarchy (for example locking a parent aggregate
 * before `Attachment`) to validate state atomically without risking AB-BA deadlocks.
 * `beforeRemove` runs inside the same transaction, only when the row is about to be removed, for
 * any extra dependent rows a caller owns.
 */
export async function removeAttachmentRecord(
  em: EntityManager,
  attachment: Attachment,
  options: { beforeLock?: () => Promise<void>; beforeRemove?: () => Promise<void> } = {},
): Promise<AttachmentRecordRemoval> {
  const isInTransaction = (em as { isInTransaction?: () => boolean }).isInTransaction
  if (typeof isInTransaction === 'function' && isInTransaction.call(em)) {
    throw new Error('[internal] removeAttachmentRecord must commit its own transaction before provider bytes are deleted')
  }
  let removal: AttachmentRecordRemoval = { removed: false, releaseStorage: false }
  let indexedSectionIds: string[] = []
  const scope = { tenantId: attachment.tenantId ?? null, organizationId: attachment.organizationId ?? null }
  await withAtomicFlush(em, [async () => {
    if (options.beforeLock) await options.beforeLock()
    removal = await lockAttachmentStorageForRemoval(em, attachment)
    if (!removal.removed) return
    const purge = await purgeDocumentStructure(em, { attachmentId: attachment.id, ...scope }, { flush: false })
    indexedSectionIds = purge.indexedSectionIds
    if (options.beforeRemove) await options.beforeRemove()
    em.remove(attachment)
  }], { transaction: true, label: 'attachments.attachment.delete' })
  if (indexedSectionIds.length > 0) await enqueuePurgedSectionSearchDelete(scope, indexedSectionIds)
  return removal
}
