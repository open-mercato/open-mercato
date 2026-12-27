/**
 * Draft restore decision helpers (spec §4.7 save model, Step 8.3).
 *
 * Pure logic behind the visual editor's per-user draft layer: whether a
 * definition id can have a server draft at all, a stable (key-order
 * insensitive) serialization used to compare editor state against persisted
 * drafts, and the restore-banner decision (draft exists? differs from the
 * loaded definition? was it based on an older definition version?).
 */

import { buildMetadataPayload } from './definition-payload'
import { readEditorAnnotations } from './editor-annotations'

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function isServerDraftEligible(definitionId: string | null | undefined): boolean {
  if (!definitionId) return false
  return UUID_PATTERN.test(definitionId)
}

function stableSerializeValue(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) {
    const items = value.map((item) => stableSerializeValue(item) ?? 'null')
    return `[${items.join(',')}]`
  }
  const record = value as Record<string, unknown>
  const entries = Object.keys(record)
    .sort((left, right) => left.localeCompare(right))
    .map((key) => {
      const serialized = stableSerializeValue(record[key])
      return serialized === undefined ? undefined : `${JSON.stringify(key)}:${serialized}`
    })
    .filter((entry): entry is string => entry !== undefined)
  return `{${entries.join(',')}}`
}

export function stableSerializeDefinition(value: unknown): string {
  return stableSerializeValue(value) ?? 'null'
}

export type DraftRestoreDecision =
  | { offerRestore: false }
  | { offerRestore: true; baseMismatch: boolean }

export type DraftRestoreInput = {
  draftDefinition: unknown
  draftMetadata?: Record<string, unknown> | null
  draftBaseUpdatedAt: string | null
  loadedDefinition: unknown
  loadedMetadata?: Record<string, unknown> | null
  definitionUpdatedAt: string | null
}

/**
 * Legacy graph-only drafts have no metadata. A present object is the editor's
 * snapshot, including an empty object when the last editable field was cleared.
 * Preserve server-owned keys that the draft API does not round-trip.
 */
export function resolveDraftMetadata(
  draft: Record<string, unknown> | null | undefined,
  loaded: Record<string, unknown> | null,
): Record<string, unknown> | null {
  const source = draft ?? loaded
  return buildMetadataPayload({
    loadedMetadata: { ...loaded, editor: source?.editor },
    category: typeof source?.category === 'string' ? source.category : '',
    tags: Array.isArray(source?.tags) ? source.tags.filter((tag): tag is string => typeof tag === 'string') : [],
    icon: typeof source?.icon === 'string' ? source.icon : '',
    annotations: readEditorAnnotations(source),
  })
}

function timestampsDiffer(base: string | null, current: string | null): boolean {
  if (!base || !current) return false
  const baseMs = Date.parse(base)
  const currentMs = Date.parse(current)
  if (Number.isNaN(baseMs) || Number.isNaN(currentMs)) return base !== current
  return baseMs !== currentMs
}

export function decideDraftRestore(input: DraftRestoreInput): DraftRestoreDecision {
  if (input.draftDefinition === null || input.draftDefinition === undefined) {
    return { offerRestore: false }
  }
  const draftSerialized = stableSerializeDefinition(input.draftDefinition)
  const loadedSerialized = stableSerializeDefinition(input.loadedDefinition)
  if (draftSerialized === loadedSerialized) {
    const loaded = input.loadedMetadata ?? null
    const draftMetadata = resolveDraftMetadata(input.draftMetadata, loaded)
    if (stableSerializeDefinition(draftMetadata) === stableSerializeDefinition(resolveDraftMetadata(null, loaded))) {
      return { offerRestore: false }
    }
  }
  return {
    offerRestore: true,
    baseMismatch: timestampsDiffer(input.draftBaseUpdatedAt, input.definitionUpdatedAt),
  }
}
