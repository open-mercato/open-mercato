import {
  registerEntityMergeParticipant,
  type EntityMergeParticipantInput,
  type EntityMergeParticipantPreflight,
  type EntityMergeParticipantPreview,
  type EntityMergeParticipantResult,
} from '@open-mercato/shared/lib/entities/merge-participants'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { getIntegration } from '@open-mercato/shared/modules/integrations/types'
import { SyncExternalIdMapping } from '../data/entities'

const PARTICIPANT_ID = 'integrations.external-mappings'
const LABEL = 'integrations.customerMerge.participantLabel'
export const CUSTOMER_MAPPING_TYPES = [
  'customers:customer_entity', 'customer_person', 'customer_company',
  'customers.person', 'customers.company', 'customers:person', 'customers:company',
] as const

function customerMappingScope(input: EntityMergeParticipantInput, recordId: string) {
  return {
    tenantId: input.tenantId,
    organizationId: input.organizationId,
    internalEntityType: { $in: [...CUSTOMER_MAPPING_TYPES] },
    internalEntityId: recordId,
    deletedAt: null,
  }
}

export async function previewCustomerExternalMappings(input: EntityMergeParticipantInput): Promise<EntityMergeParticipantPreview> {
  const sourceCount = await input.em.count(SyncExternalIdMapping, customerMappingScope(input, input.sourceId))
  const survivorCount = await input.em.count(SyncExternalIdMapping, customerMappingScope(input, input.survivorId))
  return { participantId: PARTICIPANT_ID, label: LABEL, sourceCount, survivorCount, overlapCount: 0 }
}

export async function preflightCustomerExternalMappings(input: EntityMergeParticipantInput): Promise<EntityMergeParticipantPreflight> {
  const rows = await findWithDecryption(input.em, SyncExternalIdMapping, {
    ...customerMappingScope(input, input.sourceId), internalEntityId: { $in: [input.sourceId, input.survivorId] },
  }, { fields: ['id', 'internalEntityId', 'integrationId'] }, input)
  const sourceIntegrations = new Set(rows.filter((row) => row.internalEntityId === input.sourceId).map((row) => row.integrationId))
  const conflicts = new Set(rows.filter((row) => row.internalEntityId === input.survivorId && sourceIntegrations.has(row.integrationId)).map((row) => row.integrationId))
  return {
    blockers: [...conflicts].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0)).map((integrationId) => ({
      participantId: PARTICIPANT_ID, code: 'integrations.both_mapped',
      label: 'integrations.customerMerge.bothMapped',
      params: { integration: getIntegration(integrationId)?.title ?? integrationId },
    })),
    confirmations: [], choices: [], notes: [],
  }
}

export async function mergeCustomerExternalMappings(input: EntityMergeParticipantInput): Promise<EntityMergeParticipantResult> {
  const preflight = await preflightCustomerExternalMappings(input)
  if (preflight.blockers.length > 0) throw new CrudHttpError(409, { code: 'merge_blocked', blockers: preflight.blockers })
  const moved = await input.em.nativeUpdate(SyncExternalIdMapping, {
    tenantId: input.tenantId, organizationId: input.organizationId,
    internalEntityType: { $in: [...CUSTOMER_MAPPING_TYPES] }, internalEntityId: input.sourceId,
  }, { internalEntityId: input.survivorId, updatedAt: new Date() })
  return { moved, deduplicated: 0 }
}

export function registerCustomerExternalMappingMergeParticipant(): () => void {
  return registerEntityMergeParticipant({
    id: PARTICIPANT_ID, entityId: 'customers:customer_entity', previewFeatures: ['integrations.view'],
    preview: previewCustomerExternalMappings, preflight: preflightCustomerExternalMappings, merge: mergeCustomerExternalMappings,
  })
}
