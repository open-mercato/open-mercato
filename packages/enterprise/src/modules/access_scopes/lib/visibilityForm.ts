import {
  ACCESS_SCOPE_VISIBILITY_PRESETS,
  isPresetNoWider,
  presetToRule,
  type AccessScopeVisibilityPreset,
} from './visibility'

export type VisibilitySourceAvailability = { team: boolean; hierarchy: boolean }

export type VisibilityPresetOption = {
  value: AccessScopeVisibilityPreset
  disabled: boolean
  reason: 'wider_than_read' | 'no_team_source' | 'no_hierarchy' | null
}

export type VisibilityPolicyDraft = {
  readPreset: AccessScopeVisibilityPreset
  writePreset: AccessScopeVisibilityPreset | null
}

function sourceReason(
  preset: AccessScopeVisibilityPreset,
  sources: VisibilitySourceAvailability,
): VisibilityPresetOption['reason'] {
  const rule = presetToRule(preset)
  if (!rule.restricted) return null
  if (rule.team && !sources.team) return 'no_team_source'
  if (rule.subordinates && !sources.hierarchy) return 'no_hierarchy'
  return null
}

export function readPresetOptions(sources: VisibilitySourceAvailability): VisibilityPresetOption[] {
  return ACCESS_SCOPE_VISIBILITY_PRESETS.map((value) => {
    const reason = sourceReason(value, sources)
    return { value, disabled: reason !== null, reason }
  })
}

export function writePresetOptions(
  readPreset: AccessScopeVisibilityPreset,
  sources: VisibilitySourceAvailability,
): VisibilityPresetOption[] {
  return ACCESS_SCOPE_VISIBILITY_PRESETS.map((value) => {
    const reason = !isPresetNoWider(value, readPreset) ? 'wider_than_read' : sourceReason(value, sources)
    return { value, disabled: reason !== null, reason }
  })
}

export function withReadPreset(draft: VisibilityPolicyDraft, readPreset: AccessScopeVisibilityPreset): VisibilityPolicyDraft {
  const keepWrite = draft.writePreset !== null && isPresetNoWider(draft.writePreset, readPreset)
  return { readPreset, writePreset: keepWrite ? draft.writePreset : null }
}

export function effectiveWritePreset(draft: VisibilityPolicyDraft): AccessScopeVisibilityPreset {
  return draft.writePreset ?? draft.readPreset
}

export function isVisibilityDraftDirty(draft: VisibilityPolicyDraft, stored: VisibilityPolicyDraft): boolean {
  return draft.readPreset !== stored.readPreset || draft.writePreset !== stored.writePreset
}
