import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  registerEntityMergeParticipant,
  type EntityMergeParticipantInput,
  type EntityMergeParticipantPreview,
  type EntityMergeParticipantResult,
} from '@open-mercato/shared/lib/entities/merge-participants'
import { Document, DocumentEntityLink } from '../data/entities'
import { nextDocumentVersion } from './versioning'

const PARTICIPANT_ID = 'documents.customer-links'
export const DOCUMENT_CUSTOMER_MERGE_PARTICIPANT_LABEL = 'documents.customerMerge.participantLabel'
export const DOCUMENT_CUSTOMER_MERGE_PREVIEW_FEATURES: readonly string[] = ['documents.view', 'documents.manage']

async function loadLinks(input: EntityMergeParticipantInput, includeDeleted: boolean) {
  return findWithDecryption(
    input.em,
    DocumentEntityLink,
    {
      tenantId: input.tenantId,
      organizationId: input.organizationId,
      ...(includeDeleted ? {} : { deletedAt: null }),
      customerEntityId: { $in: [input.survivorId, input.sourceId] },
    },
    { disableIdentityMap: true, ...(includeDeleted ? { filters: false } : {}) },
    { tenantId: input.tenantId, organizationId: input.organizationId },
  )
}

export async function previewDocumentCustomerLinks(
  input: EntityMergeParticipantInput,
): Promise<EntityMergeParticipantPreview> {
  const links = await loadLinks(input, false)
  const documentIds = [...new Set(links.map((link) => link.documentId))]
  const scope = { tenantId: input.tenantId, organizationId: input.organizationId }
  const documents = documentIds.length > 0
    ? await findWithDecryption(input.em, Document, { ...scope, id: { $in: documentIds }, deletedAt: null }, { fields: ['id'] }, scope)
    : []
  const liveDocumentIds = new Set(documents.map((document) => document.id))
  const liveLinks = links.filter((link) => liveDocumentIds.has(link.documentId))
  const survivorDocuments = new Set(
    liveLinks.filter((link) => link.customerEntityId === input.survivorId).map((link) => link.documentId),
  )
  const sourceDocuments = new Set(
    liveLinks.filter((link) => link.customerEntityId === input.sourceId).map((link) => link.documentId),
  )
  let overlapCount = 0
  for (const documentId of sourceDocuments) if (survivorDocuments.has(documentId)) overlapCount += 1
  return {
    participantId: PARTICIPANT_ID,
    label: DOCUMENT_CUSTOMER_MERGE_PARTICIPANT_LABEL,
    sourceCount: sourceDocuments.size,
    survivorCount: survivorDocuments.size,
    overlapCount,
  }
}

export async function mergeDocumentCustomerLinks(
  input: EntityMergeParticipantInput,
): Promise<EntityMergeParticipantResult> {
  const links = await loadLinks(input, true)
  const survivorLinks = links.filter((link) => link.customerEntityId === input.survivorId)
  const survivorActiveDocuments = new Set(
    survivorLinks.filter((link) => !link.deletedAt).map((link) => link.documentId),
  )
  const survivorAnyDocuments = new Set(survivorLinks.map((link) => link.documentId))
  const sourceLinks = links
    .filter((link) => link.customerEntityId === input.sourceId)
    .sort((left, right) => Number(Boolean(left.deletedAt)) - Number(Boolean(right.deletedAt)))
  const duplicateIds: string[] = []
  const moving: DocumentEntityLink[] = []
  for (const link of sourceLinks) {
    const active = !link.deletedAt
    const occupied = active
      ? survivorActiveDocuments.has(link.documentId)
      : survivorAnyDocuments.has(link.documentId)
    if (occupied) {
      duplicateIds.push(link.id)
      continue
    }
    moving.push(link)
    if (active) survivorActiveDocuments.add(link.documentId)
    survivorAnyDocuments.add(link.documentId)
  }
  if (duplicateIds.length > 0) {
    await input.em.nativeDelete(DocumentEntityLink, {
      id: { $in: duplicateIds },
      tenantId: input.tenantId,
      organizationId: input.organizationId,
    })
  }
  if (moving.length > 0) {
    const newestVersion = moving.reduce(
      (latest, link) => (link.updatedAt.getTime() > latest.getTime() ? link.updatedAt : latest),
      moving[0].updatedAt,
    )
    await input.em.nativeUpdate(DocumentEntityLink, {
      id: { $in: moving.map((link) => link.id) },
      tenantId: input.tenantId,
      organizationId: input.organizationId,
      customerEntityId: input.sourceId,
    }, { customerEntityId: input.survivorId, updatedAt: nextDocumentVersion(newestVersion) })
  }
  return { moved: moving.length, deduplicated: duplicateIds.length }
}

export function registerDocumentCustomerMergeParticipant(): () => void {
  return registerEntityMergeParticipant({
    id: PARTICIPANT_ID,
    entityId: 'customers:customer_entity',
    previewFeatures: DOCUMENT_CUSTOMER_MERGE_PREVIEW_FEATURES,
    preview: previewDocumentCustomerLinks,
    merge: mergeDocumentCustomerLinks,
  })
}
