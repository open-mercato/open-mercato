export const ACCESS_SCOPE_VISIBILITY_PRESETS = [
  'open',
  'own',
  'own_team',
  'own_subordinates',
  'own_team_subordinates',
] as const

export type AccessScopeVisibilityPreset = typeof ACCESS_SCOPE_VISIBILITY_PRESETS[number]

export type RelationshipRule =
  | { restricted: false }
  | { restricted: true; team: boolean; subordinates: boolean }

export type VisibilityPolicyRules = {
  read: RelationshipRule
  write: RelationshipRule
}

export type StoredVisibilityPolicy = {
  readRule: string
  readIncludeTeam: boolean
  readIncludeSubordinates: boolean
  writeRule: string | null
  writeIncludeTeam: boolean | null
  writeIncludeSubordinates: boolean | null
}

const OPEN_RULE: RelationshipRule = { restricted: false }

export const OPEN_VISIBILITY_RULES: VisibilityPolicyRules = { read: OPEN_RULE, write: OPEN_RULE }

export function presetToRule(preset: AccessScopeVisibilityPreset): RelationshipRule {
  if (preset === 'open') return OPEN_RULE
  return {
    restricted: true,
    team: preset === 'own_team' || preset === 'own_team_subordinates',
    subordinates: preset === 'own_subordinates' || preset === 'own_team_subordinates',
  }
}

export function ruleToPreset(rule: RelationshipRule): AccessScopeVisibilityPreset {
  if (!rule.restricted) return 'open'
  if (rule.team && rule.subordinates) return 'own_team_subordinates'
  if (rule.team) return 'own_team'
  if (rule.subordinates) return 'own_subordinates'
  return 'own'
}

export function isRuleNoWider(candidate: RelationshipRule, reference: RelationshipRule): boolean {
  if (!reference.restricted) return true
  if (!candidate.restricted) return false
  return (!candidate.team || reference.team) && (!candidate.subordinates || reference.subordinates)
}

export function isPresetNoWider(candidate: AccessScopeVisibilityPreset, reference: AccessScopeVisibilityPreset): boolean {
  return isRuleNoWider(presetToRule(candidate), presetToRule(reference))
}

function storedRule(rule: string | null, team: boolean | null, subordinates: boolean | null): RelationshipRule {
  if (rule !== 'restricted') return OPEN_RULE
  return { restricted: true, team: team === true, subordinates: subordinates === true }
}

export function resolveVisibilityPolicyRules(policy: StoredVisibilityPolicy | null): VisibilityPolicyRules {
  if (!policy) return OPEN_VISIBILITY_RULES
  const read = storedRule(policy.readRule, policy.readIncludeTeam, policy.readIncludeSubordinates)
  if (policy.writeRule === null) return { read, write: read }
  const write = storedRule(policy.writeRule, policy.writeIncludeTeam, policy.writeIncludeSubordinates)
  return { read, write: isRuleNoWider(write, read) ? write : read }
}

export type StoredVisibilityRule = 'open' | 'restricted'

export type StoredVisibilityPresets = StoredVisibilityPolicy & {
  readRule: StoredVisibilityRule
  writeRule: StoredVisibilityRule | null
}

export function storeVisibilityPresets(
  readPreset: AccessScopeVisibilityPreset,
  writePreset: AccessScopeVisibilityPreset | null,
): StoredVisibilityPresets {
  const read = presetToRule(readPreset)
  const write = writePreset === null ? null : presetToRule(writePreset)
  return {
    readRule: read.restricted ? 'restricted' : 'open',
    readIncludeTeam: read.restricted && read.team,
    readIncludeSubordinates: read.restricted && read.subordinates,
    writeRule: write === null ? null : write.restricted ? 'restricted' : 'open',
    writeIncludeTeam: write === null ? null : write.restricted && write.team,
    writeIncludeSubordinates: write === null ? null : write.restricted && write.subordinates,
  }
}
