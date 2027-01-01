import type { AccessScopeFieldPolicyItem } from '../data/validators'
import {
  ACCESS_SCOPE_MASK_FIXED_TEXT_MAX,
  ACCESS_SCOPE_MASK_KEEP_LAST_MAX,
  applyMaskRule,
  validateMaskRule,
  type AccessScopeMaskRule,
  type AccessScopeMaskRuleIssue,
} from './fieldMasks'

export type FieldPolicyAccessChoice = 'visible' | 'read_only' | 'masked' | 'hidden'
export type FieldPolicyMaskKind = 'default' | 'keep_last' | 'fixed' | 'regex'

export type FieldPolicyDraft = {
  access: FieldPolicyAccessChoice
  maskKind: FieldPolicyMaskKind
  keepLast: string
  fixedText: string
  pattern: string
  replacement: string
  revealFeatures: string
  editFeatures: string
  revealRequiresAction: boolean
}

export type FieldPolicyDraftIssue = AccessScopeMaskRuleIssue | 'feature_invalid'

export type FieldPolicySubmission =
  | { kind: 'delete' }
  | {
    kind: 'update'
    payload: {
      defaultAccess: 'read_only' | 'masked' | 'hidden'
      maskRule: AccessScopeMaskRule | null
      revealFeatures: string[]
      editFeatures: string[]
      revealRequiresAction: boolean
    }
  }
  | { kind: 'none' }

const FEATURE_PATTERN = /^[a-z0-9_:.*-]+$/

/** A derived field is never writable or revealed on demand, so its draft drops those two settings. */
export function draftFromItem(item: AccessScopeFieldPolicyItem): FieldPolicyDraft {
  const rule = item.maskRule
  return {
    access: item.configured && item.defaultAccess ? item.defaultAccess : 'visible',
    maskKind: rule?.kind ?? 'default',
    keepLast: rule?.kind === 'keep_last' ? String(rule.count) : '4',
    fixedText: rule?.kind === 'fixed' ? rule.text : '',
    pattern: rule?.kind === 'regex' ? rule.pattern : '',
    replacement: rule?.kind === 'regex' ? rule.replacement : '',
    revealFeatures: item.revealFeatures.join(', '),
    editFeatures: item.derivedFrom === null ? item.editFeatures.join(', ') : '',
    revealRequiresAction: item.derivedFrom === null && item.revealRequiresAction,
  }
}

export function parseFeatureList(value: string): string[] {
  return Array.from(new Set(value.split(/[\s,]+/).map((entry) => entry.trim()).filter((entry) => entry.length > 0)))
}

/** The mask rule of a draft; null = the default mask. Not validated. */
export function draftMaskRule(draft: FieldPolicyDraft): AccessScopeMaskRule | null {
  if (draft.maskKind === 'keep_last') return { kind: 'keep_last', count: Number(draft.keepLast) }
  if (draft.maskKind === 'fixed') return { kind: 'fixed', text: draft.fixedText }
  if (draft.maskKind === 'regex') return { kind: 'regex', pattern: draft.pattern, replacement: draft.replacement }
  return null
}

/** Client-side validation mirroring the server (`accessScopeMaskRuleSchema` and the unlock feature pattern). */
export function validateFieldPolicyDraft(draft: FieldPolicyDraft): FieldPolicyDraftIssue | null {
  if (draft.access === 'masked') {
    const rule = draftMaskRule(draft)
    if (rule) {
      if (rule.kind === 'keep_last' && (!Number.isInteger(rule.count) || rule.count < 1 || rule.count > ACCESS_SCOPE_MASK_KEEP_LAST_MAX)) return 'invalid_count'
      if (rule.kind === 'fixed' && rule.text.length > ACCESS_SCOPE_MASK_FIXED_TEXT_MAX) return 'text_too_long'
      const issue = validateMaskRule(rule)
      if (issue) return issue
    }
  }
  if (draft.access === 'visible') return null
  const features = [
    ...(draft.access === 'read_only' ? [] : parseFeatureList(draft.revealFeatures)),
    ...parseFeatureList(draft.editFeatures),
  ]
  if (features.some((feature) => feature.length > 200 || !FEATURE_PATTERN.test(feature))) return 'feature_invalid'
  return null
}

export function previewMask(draft: FieldPolicyDraft, sample: string): string {
  return applyMaskRule(draftMaskRule(draft), sample)
}

export function buildFieldPolicySubmission(item: AccessScopeFieldPolicyItem, draft: FieldPolicyDraft): FieldPolicySubmission {
  if (draft.access === 'visible') return item.configured ? { kind: 'delete' } : { kind: 'none' }
  return {
    kind: 'update',
    payload: {
      defaultAccess: draft.access,
      maskRule: draft.access === 'masked' ? draftMaskRule(draft) : null,
      revealFeatures: draft.access === 'read_only' ? [] : parseFeatureList(draft.revealFeatures),
      editFeatures: parseFeatureList(draft.editFeatures),
      revealRequiresAction: draft.access === 'read_only' ? false : draft.revealRequiresAction,
    },
  }
}
