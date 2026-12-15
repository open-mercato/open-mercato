import type {
  EntityMergeParticipantChoice,
  EntityMergeParticipantChoiceSelection,
  EntityMergeParticipantPreflight,
  EntityMergeParticipantPreview,
} from '@open-mercato/shared/lib/entities/merge-participants'

export type EntityMergeKind = 'people' | 'companies'
export type EntityMergeSide = 'left' | 'right'
export type EntityMergeFieldChoice = EntityMergeSide | 'custom'
export type EntityMergeAddress = {
  id: string
  name?: string | null
  addressLine1?: string | null
  addressLine2?: string | null
  city?: string | null
  region?: string | null
  postalCode?: string | null
  country?: string | null
  isPrimary: boolean
}
export type EntityMergeRecord = {
  id: string
  profileId: string
  organizationId?: string
  createdAt: string
  updatedAt: string
  fields: Record<string, unknown>
  fieldLabels?: Record<string, string | null>
  customFields: Record<string, unknown>
  addresses: EntityMergeAddress[]
}
export type EntityMergePreview = {
  left: EntityMergeRecord
  right: EntityMergeRecord
  survivorId?: string
  participants: EntityMergeParticipantPreview[]
  preflight: EntityMergeParticipantPreflight
}
export type EntityMergeRequest = {
  leftId: string
  rightId: string
  survivorId: string
  sourceId: string
  survivorUpdatedAt: string
  sourceUpdatedAt: string
  values: Record<string, unknown>
  customFields: Record<string, unknown>
  primaryAddressId: string | null
  confirmations: string[]
  choices: Record<string, EntityMergeParticipantChoiceSelection>
}

export function buildEntityMergeHref(kind: EntityMergeKind, records: Array<{ id: string }>): string | null {
  if (records.length !== 2 || records[0].id.toLowerCase() === records[1].id.toLowerCase()) return null
  return `/backend/customers/${kind}/merge?${new URLSearchParams({ left: records[0].id, right: records[1].id })}`
}

export function selectEntityMergePriceGroup(choice: EntityMergeParticipantChoice, side: EntityMergeSide): EntityMergeParticipantChoiceSelection {
  return {
    side,
    left: choice.left.map(({ id, updatedAt }) => ({ id, updatedAt })),
    right: choice.right.map(({ id, updatedAt }) => ({ id, updatedAt })),
  }
}

export function isCurrentEntityMergePriceSelection(choice: EntityMergeParticipantChoice, selection?: EntityMergeParticipantChoiceSelection): boolean {
  if (!selection) return false
  return (['left', 'right'] as const).every((side) => {
    const versions = new Map(selection[side].map(({ id, updatedAt }) => [id, updatedAt]))
    return versions.size === selection[side].length && versions.size === choice[side].length
      && choice[side].every(({ id, updatedAt }) => versions.get(id) === updatedAt)
  })
}
