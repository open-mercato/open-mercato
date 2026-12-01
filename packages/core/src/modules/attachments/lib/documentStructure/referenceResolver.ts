import type { EntityManager } from '@mikro-orm/postgresql'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type {
  AgentReferenceResolver,
  ReferenceLookup,
  ReferenceResolution,
  ReferenceResolverScope,
} from '@open-mercato/shared/lib/ai/referenceResolver'
import { Attachment, AttachmentDocumentExtraction, AttachmentDocumentSection } from '../../data/entities'
import { parseCitationRef } from './locator'

export const DOCUMENT_SECTION_REFERENCE_RESOLVER_ID = 'attachments.document_section'

type ParsedLookup = { lookup: ReferenceLookup; attachmentId: string; anchorKey: string }

function newestExtractionPerAttachment(
  extractions: ReadonlyArray<Pick<AttachmentDocumentExtraction, 'id' | 'attachmentId' | 'createdAt'>>,
): Map<string, string> {
  const newest = new Map<string, { id: string; createdAt: number }>()
  for (const extraction of extractions) {
    const createdAt = extraction.createdAt instanceof Date ? extraction.createdAt.getTime() : 0
    const current = newest.get(extraction.attachmentId)
    if (!current || createdAt > current.createdAt) newest.set(extraction.attachmentId, { id: extraction.id, createdAt })
  }
  return new Map(Array.from(newest, ([attachmentId, { id }]) => [attachmentId, id]))
}

/**
 * Resolves document-section citations — `<attachmentId>#<anchorKey>`, the `ref`
 * that `attachments.get_document_sections` emits — for the agent orchestrator's
 * `reference_exists` integrity rule. A ref exists when the attachment belongs to
 * the run's tenant and organization and the section is in its live (newest
 * non-deleted) extraction. The version is the section's `textSha256`, so a ref
 * pinned to an older text reports `version_mismatch`.
 *
 * Read-only and scope-only: the resolver contract carries no user, so partition
 * access rules are not evaluated, and only a status and a hash are returned —
 * never section content. Refs are matched exactly (no case folding); a malformed
 * ref is `not_found`. Three batched queries answer the whole batch.
 */
export function createDocumentSectionReferenceResolver(em: EntityManager): AgentReferenceResolver {
  return {
    id: DOCUMENT_SECTION_REFERENCE_RESOLVER_ID,
    contractVersion: 1,
    async resolve(refs: ReferenceLookup[], scope: ReferenceResolverScope) {
      const resolutions = new Map<string, ReferenceResolution>()
      const parsed: ParsedLookup[] = []
      for (const lookup of refs) {
        const citation = parseCitationRef(lookup.id)
        if (citation) parsed.push({ lookup, ...citation })
        else resolutions.set(lookup.id, { status: 'not_found' })
      }
      if (parsed.length === 0) return resolutions
      if (!scope.tenantId || !scope.organizationId) {
        throw new Error('[internal] document section resolver requires a tenant and organization scope')
      }

      const scopeFilter = { tenantId: scope.tenantId, organizationId: scope.organizationId }
      const attachmentIds = Array.from(new Set(parsed.map((entry) => entry.attachmentId)))
      const attachments = await findWithDecryption(
        em,
        Attachment,
        { ...scopeFilter, id: { $in: attachmentIds } },
        { fields: ['id'] },
        scopeFilter,
      )
      const knownAttachmentIds = attachments.map((attachment) => attachment.id)
      const extractions = knownAttachmentIds.length > 0
        ? await findWithDecryption(
            em,
            AttachmentDocumentExtraction,
            { ...scopeFilter, attachmentId: { $in: knownAttachmentIds }, deletedAt: null },
            { fields: ['id', 'attachmentId', 'createdAt'] },
            scopeFilter,
          )
        : []
      const liveExtractionByAttachment = newestExtractionPerAttachment(extractions)
      const liveExtractionIds = Array.from(new Set(liveExtractionByAttachment.values()))
      const sections = liveExtractionIds.length > 0
        ? await findWithDecryption(
            em,
            AttachmentDocumentSection,
            {
              ...scopeFilter,
              extractionId: { $in: liveExtractionIds },
              anchorKey: { $in: Array.from(new Set(parsed.map((entry) => entry.anchorKey))) },
            },
            { fields: ['extractionId', 'anchorKey', 'textSha256'] },
            scopeFilter,
          )
        : []
      const sectionHashes = new Map<string, string>()
      for (const section of sections) {
        const key = `${section.extractionId}#${section.anchorKey}`
        if (!sectionHashes.has(key)) sectionHashes.set(key, section.textSha256)
      }

      for (const { lookup, attachmentId, anchorKey } of parsed) {
        const extractionId = liveExtractionByAttachment.get(attachmentId)
        const currentVersion = extractionId ? sectionHashes.get(`${extractionId}#${anchorKey}`) : undefined
        if (currentVersion === undefined) {
          resolutions.set(lookup.id, { status: 'not_found' })
        } else if (lookup.version && lookup.version !== currentVersion) {
          resolutions.set(lookup.id, { status: 'version_mismatch', currentVersion })
        } else {
          resolutions.set(lookup.id, { status: 'exists', version: currentVersion })
        }
      }
      return resolutions
    },
  }
}
