import type { EntityManager } from '@mikro-orm/postgresql'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type {
  AgentReferenceResolver,
  ReferenceLookup,
  ReferenceResolution,
  ReferenceResolverScope,
} from '@open-mercato/shared/lib/ai/referenceResolver'
import {
  Attachment,
  AttachmentDocumentExtraction,
  AttachmentDocumentSection,
  AttachmentPartition,
} from '../../data/entities'
import { buildAttachmentAccessAuth } from '../access-rows'
import { evaluateAttachmentAccess, type AttachmentAccessContext } from '../access-runner'
import { primeAttachmentParentFeatures } from '../parent-entity-access'
import { attachmentPartitionVisibility, indexAttachmentPartitions } from '../partitionScope'
import { parseCitationRef } from './locator'

export const DOCUMENT_SECTION_REFERENCE_RESOLVER_ID = 'attachments.document_section'

const RESOLVER_PRINCIPAL = 'attachments:document-section-resolver'

const ATTACHMENT_ACCESS_FIELDS = [
  'id',
  'entityId',
  'recordId',
  'partitionCode',
  'tenantId',
  'organizationId',
  'fileName',
  'mimeType',
  'storageMetadata',
] as const

type ParsedLookup = { lookup: ReferenceLookup; attachmentId: string; anchorKey: string }

export type DocumentSectionReferenceResolverDeps = {
  accessContext?: () => AttachmentAccessContext
}

type ResolverAccess = { auth: NonNullable<AuthContext>; context: AttachmentAccessContext | null }

function resolveAccess(scope: ReferenceResolverScope, deps: DocumentSectionReferenceResolverDeps): ResolverAccess {
  const serviceAuth = { sub: RESOLVER_PRINCIPAL, tenantId: scope.tenantId, orgId: scope.organizationId }
  if (!scope.principal) return { auth: serviceAuth, context: null }
  const userAuth = buildAttachmentAccessAuth({
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    userId: scope.principal.userId,
    apiKeyId: scope.principal.apiKeyId ?? null,
    apiKeyUserId: scope.principal.apiKeyId ? scope.principal.userId : null,
  })
  return { auth: userAuth ?? serviceAuth, context: userAuth ? deps.accessContext?.() ?? null : null }
}

async function readableAttachmentIds(
  em: EntityManager,
  attachments: ReadonlyArray<Attachment>,
  access: ResolverAccess,
  scopeFilter: { tenantId: string; organizationId: string },
): Promise<string[]> {
  if (attachments.length === 0) return []
  const partitions = await findWithDecryption(
    em,
    AttachmentPartition,
    {
      code: { $in: Array.from(new Set(attachments.map((attachment) => attachment.partitionCode))) },
      ...attachmentPartitionVisibility(scopeFilter),
    },
    undefined,
    scopeFilter,
  )
  const resolvePartition = indexAttachmentPartitions(partitions)
  const candidates: Array<{ attachment: Attachment; partition: NonNullable<ReturnType<typeof resolvePartition>> }> = []
  for (const attachment of attachments) {
    const partition = resolvePartition(attachment.partitionCode, attachment)
    if (!partition) continue
    candidates.push({ attachment, partition })
  }
  if (access.context?.parentFeatureCache && candidates.length > 0) {
    await primeAttachmentParentFeatures(
      access.context.container,
      candidates.map(({ attachment }) => attachment),
      access.context.parentFeatureCache,
      'view',
      em,
    )
  }
  const readable: string[] = []
  for (const { attachment, partition } of candidates) {
    const decision = await evaluateAttachmentAccess({
      auth: access.auth,
      attachment,
      partition,
      action: 'read',
      context: access.context,
      em,
      requireAuthForPublic: true,
      requireParentEntityAccess: access.context !== null,
    })
    if (decision.ok) readable.push(attachment.id)
  }
  return readable
}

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
 * Each cited attachment must also pass the same read authorization as the
 * document-structure read path (`evaluateAttachmentAccess`, action `read`) for
 * the scope's `principal` — the identity the run's tools act as. Without a
 * principal the lookup runs as a service with no user, so owner-protected
 * attachments are refused. A ref the principal cannot read is `not_found`, with
 * no version, so neither its existence nor its hash leaks.
 *
 * Read-only: only a status and a hash are returned — never section content.
 * Refs are matched exactly (no case folding); a malformed ref is `not_found`.
 * Four batched queries (attachments, partitions, extractions, sections) answer
 * the whole batch.
 */
export function createDocumentSectionReferenceResolver(
  em: EntityManager,
  deps: DocumentSectionReferenceResolverDeps = {},
): AgentReferenceResolver {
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
        { fields: [...ATTACHMENT_ACCESS_FIELDS] },
        scopeFilter,
      )
      const knownAttachmentIds = await readableAttachmentIds(em, attachments, resolveAccess(scope, deps), scopeFilter)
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
