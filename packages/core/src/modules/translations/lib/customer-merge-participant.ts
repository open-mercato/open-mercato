import {
  registerEntityMergeParticipant,
  type EntityMergeParticipantInput,
  type EntityMergeParticipantPreview,
  type EntityMergeParticipantResult,
} from '@open-mercato/shared/lib/entities/merge-participants'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { EntityTranslation } from '../data/entities'

const PARTICIPANT_ID = 'translations.entity'
const LABEL = 'translations.customerMerge.participantLabel'
const CUSTOMER_TYPES = new Set(['customers:customer_entity', 'customers:customer_person_profile', 'customers:customer_company_profile'])

function references(input: EntityMergeParticipantInput) {
  return [{ entityId: input.entityId, sourceId: input.sourceId, survivorId: input.survivorId }, ...(input.relatedRecords ?? [])]
    .filter((reference) => CUSTOMER_TYPES.has(reference.entityId))
}

export function mergeMissingTranslationValues(
  survivor: EntityTranslation['translations'],
  source: EntityTranslation['translations'],
): EntityTranslation['translations'] {
  const result = { ...survivor }
  for (const [locale, fields] of Object.entries(source)) {
    result[locale] = { ...fields, ...result[locale] }
  }
  return result
}

export async function previewCustomerTranslations(input: EntityMergeParticipantInput): Promise<EntityMergeParticipantPreview> {
  let sourceCount = 0
  let survivorCount = 0
  let overlapCount = 0
  for (const reference of references(input)) {
    const scope = { tenantId: input.tenantId, organizationId: input.organizationId, entityType: reference.entityId }
    const sources = await input.em.count(EntityTranslation, { ...scope, entityId: reference.sourceId })
    const survivors = await input.em.count(EntityTranslation, { ...scope, entityId: reference.survivorId })
    sourceCount += sources
    survivorCount += survivors
    overlapCount += Math.min(sources, survivors)
  }
  return { participantId: PARTICIPANT_ID, label: LABEL, sourceCount, survivorCount, overlapCount }
}

export async function mergeCustomerTranslations(input: EntityMergeParticipantInput): Promise<EntityMergeParticipantResult> {
  let moved = 0
  let deduplicated = 0
  for (const reference of references(input)) {
    const rows = await findWithDecryption(input.em, EntityTranslation, {
      tenantId: input.tenantId, organizationId: input.organizationId,
      entityType: reference.entityId, entityId: { $in: [reference.sourceId, reference.survivorId] },
    }, { orderBy: { id: 'asc' } }, input)
    let survivor = rows.find((row) => row.entityId === reference.survivorId)
    for (const source of rows.filter((row) => row.entityId === reference.sourceId)) {
      if (survivor) {
        survivor.translations = mergeMissingTranslationValues(survivor.translations, source.translations)
        survivor.updatedAt = new Date()
        input.em.remove(source)
        deduplicated += 1
      } else {
        source.entityId = reference.survivorId
        source.updatedAt = new Date()
        survivor = source
        moved += 1
      }
    }
    await input.em.flush()
  }
  return { moved, deduplicated }
}

export function registerCustomerTranslationMergeParticipant(): () => void {
  return registerEntityMergeParticipant({
    id: PARTICIPANT_ID, entityId: 'customers:customer_entity', previewFeatures: ['translations.view'],
    preview: previewCustomerTranslations, merge: mergeCustomerTranslations,
  })
}
