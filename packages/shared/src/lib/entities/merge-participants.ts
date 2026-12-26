import type { EntityManager } from '@mikro-orm/postgresql'

export type EntityMergeScope = {
  tenantId: string
  organizationId: string
}

export type EntityMergeCallerFeatureCheck = (required: readonly string[]) => Promise<boolean>

export type EntityMergeParticipantInput = EntityMergeScope & {
  em: EntityManager
  entityId: string
  survivorId: string
  sourceId: string
  callerHasFeatures?: EntityMergeCallerFeatureCheck
  decisionContext?: EntityMergeParticipantDecisionContext
  relatedRecords?: Array<{ entityId: string; survivorId: string; sourceId: string }>
}

export type EntityMergeParticipantPreview = {
  participantId: string
  label: string
  sourceCount: number
  survivorCount: number
  overlapCount: number
}

export type EntityMergeParticipantResult = {
  moved: number
  deduplicated: number
  affectedRecords?: Array<{
    entityId: string
    recordId: string
    action: 'updated' | 'deleted'
    cacheAliases?: string[]
  }>
}

export type EntityMergeParticipantFinding = {
  participantId: string
  code: string
  label: string
  params?: Record<string, string | number>
}

export type EntityMergeParticipantChoiceRow = {
  id: string
  updatedAt: string
  values: Record<string, string | number | null>
}

export type EntityMergeParticipantChoice = EntityMergeParticipantFinding & {
  key: string
  left: EntityMergeParticipantChoiceRow[]
  right: EntityMergeParticipantChoiceRow[]
}

export type EntityMergeParticipantChoiceSelection = {
  side: 'left' | 'right'
  left: Array<Pick<EntityMergeParticipantChoiceRow, 'id' | 'updatedAt'>>
  right: Array<Pick<EntityMergeParticipantChoiceRow, 'id' | 'updatedAt'>>
}

export type EntityMergeParticipantDecisionContext = {
  leftId: string
  rightId: string
  confirmations: string[]
  choices: Record<string, EntityMergeParticipantChoiceSelection>
}

export type EntityMergeParticipantPreflight = {
  blockers: EntityMergeParticipantFinding[]
  confirmations: EntityMergeParticipantFinding[]
  choices: EntityMergeParticipantChoice[]
  notes: EntityMergeParticipantFinding[]
}

export type EntityMergeParticipant = {
  id: string
  entityId: string
  previewFeatures?: readonly string[]
  previewAvailable?: (input: EntityMergeParticipantInput) => Promise<boolean>
  preview?: (input: EntityMergeParticipantInput) => Promise<EntityMergeParticipantPreview>
  preflight?: (input: EntityMergeParticipantInput) => Promise<EntityMergeParticipantPreflight>
  merge: (input: EntityMergeParticipantInput) => Promise<EntityMergeParticipantResult>
}

const REGISTRY_KEY = '__openMercatoEntityMergeParticipants__'

function registry(): Map<string, EntityMergeParticipant> {
  const scope = globalThis as Record<string, unknown>
  const current = scope[REGISTRY_KEY]
  if (current instanceof Map) return current as Map<string, EntityMergeParticipant>
  const created = new Map<string, EntityMergeParticipant>()
  scope[REGISTRY_KEY] = created
  return created
}

function participantKey(entityId: string, participantId: string): string {
  return `${entityId}\u0000${participantId}`
}

export function registerEntityMergeParticipant(participant: EntityMergeParticipant): () => void {
  const key = participantKey(participant.entityId, participant.id)
  registry().set(key, participant)
  return () => {
    if (registry().get(key) === participant) registry().delete(key)
  }
}

export function listEntityMergeParticipants(entityId: string): readonly EntityMergeParticipant[] {
  return Array.from(registry().values())
    .filter((participant) => participant.entityId === entityId)
    .sort((left, right) => left.id.localeCompare(right.id))
}

export async function canPreviewEntityMergeParticipant(
  participant: EntityMergeParticipant,
  input: Pick<EntityMergeParticipantInput, 'callerHasFeatures'> | EntityMergeParticipantInput,
): Promise<boolean> {
  if (!participant.preview) return false
  return canViewEntityMergeParticipant(participant, input)
}

async function canViewEntityMergeParticipant(
  participant: EntityMergeParticipant,
  input: Pick<EntityMergeParticipantInput, 'callerHasFeatures'> | EntityMergeParticipantInput,
): Promise<boolean> {
  const required = participant.previewFeatures ?? []
  if (required.length > 0 && !(await input.callerHasFeatures?.(required))) return false
  if (!participant.previewAvailable) return true
  return 'em' in input && participant.previewAvailable(input)
}

export async function collectEntityMergeParticipantPreviews(
  input: EntityMergeParticipantInput,
): Promise<EntityMergeParticipantPreview[]> {
  const previews = await Promise.all(listEntityMergeParticipants(input.entityId).map(async (participant) => {
    if (!participant.preview) return null
    if (!(await canPreviewEntityMergeParticipant(participant, input))) return null
    return participant.preview(input)
  }))
  return previews.filter((preview): preview is EntityMergeParticipantPreview => preview !== null)
}

export async function collectEntityMergePreflight(
  input: EntityMergeParticipantInput,
): Promise<EntityMergeParticipantPreflight> {
  const result: EntityMergeParticipantPreflight = { blockers: [], confirmations: [], choices: [], notes: [] }
  for (const participant of listEntityMergeParticipants(input.entityId)) {
    if (!participant.preflight) continue
    const findings = await participant.preflight(input)
    result.blockers.push(...findings.blockers)
    result.confirmations.push(...findings.confirmations)
    if (await canViewEntityMergeParticipant(participant, input)) {
      result.choices.push(...findings.choices)
      result.notes.push(...findings.notes)
    } else if (findings.choices.length > 0) {
      result.blockers.push({
        participantId: participant.id,
        code: 'merge_choice_forbidden',
        label: 'entities.merge.choice_forbidden',
      })
    }
  }
  return result
}

function sameChoiceRows(
  current: EntityMergeParticipantChoiceRow[],
  accepted: EntityMergeParticipantChoiceSelection['left'],
): boolean {
  if (current.length === 0 || current.length !== accepted.length) return false
  const versions = new Map(accepted.map((row) => [row.id, row.updatedAt]))
  if (versions.size !== accepted.length || new Set(current.map((row) => row.id)).size !== current.length) return false
  return current.every((row) => versions.get(row.id) === row.updatedAt)
}

export function validateEntityMergeParticipantChoices(
  choices: readonly EntityMergeParticipantChoice[],
  selections: Readonly<Record<string, EntityMergeParticipantChoiceSelection>>,
): { missing: string[]; changed: string[] } {
  const missing = new Set<string>()
  const changed = new Set<string>()
  const currentKeys = new Set<string>()
  for (const choice of choices) {
    if (currentKeys.has(choice.key)) changed.add(choice.key)
    currentKeys.add(choice.key)
    if (!Object.hasOwn(selections, choice.key)) {
      missing.add(choice.key)
      continue
    }
    const selection = selections[choice.key]
    const rowIds = [...choice.left, ...choice.right].map((row) => row.id)
    if (
      (selection.side !== 'left' && selection.side !== 'right')
      || new Set(rowIds).size !== rowIds.length
      || !sameChoiceRows(choice.left, selection.left)
      || !sameChoiceRows(choice.right, selection.right)
    ) changed.add(choice.key)
  }
  for (const key of Object.keys(selections)) {
    if (!currentKeys.has(key)) changed.add(key)
  }
  return { missing: [...missing], changed: [...changed] }
}

export function resetEntityMergeParticipantsForTests(): void {
  registry().clear()
}
