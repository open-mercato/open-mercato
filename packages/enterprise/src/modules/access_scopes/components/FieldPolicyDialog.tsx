"use client"

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { Alert, AlertDescription } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@open-mercato/ui/primitives/dialog'
import { Input } from '@open-mercato/ui/primitives/input'
import { Label } from '@open-mercato/ui/primitives/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@open-mercato/ui/primitives/select'
import { SwitchField } from '@open-mercato/ui/primitives/switch-field'
import type { AccessScopeFieldPolicyItem } from '../data/validators'
import {
  draftFromItem,
  previewMask,
  validateFieldPolicyDraft,
  type FieldPolicyAccessChoice,
  type FieldPolicyDraft,
  type FieldPolicyDraftIssue,
  type FieldPolicyMaskKind,
} from '../lib/fieldPolicyForm'

const ACCESS_CHOICES: FieldPolicyAccessChoice[] = ['visible', 'read_only', 'masked', 'hidden']
const MASK_KINDS: FieldPolicyMaskKind[] = ['default', 'keep_last', 'fixed', 'regex']

export function useFieldAccessChoiceLabels(): Record<FieldPolicyAccessChoice, string> {
  const t = useT()
  return {
    visible: t('access_scopes.fieldPolicies.access.visible', 'Visible (no policy)'),
    read_only: t('access_scopes.fieldPolicies.access.read_only', 'Read-only'),
    masked: t('access_scopes.fieldPolicies.access.masked', 'Masked'),
    hidden: t('access_scopes.fieldPolicies.access.hidden', 'Hidden'),
  }
}

export type FieldPolicyDialogProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  item: AccessScopeFieldPolicyItem
  isSaving: boolean
  onSubmit: (draft: FieldPolicyDraft) => void
}

export function FieldPolicyDialog({ open, onOpenChange, item, isSaving, onSubmit }: FieldPolicyDialogProps) {
  const t = useT()
  const accessLabels = useFieldAccessChoiceLabels()
  const [draft, setDraft] = React.useState<FieldPolicyDraft>(() => draftFromItem(item))
  const [sample, setSample] = React.useState('4111111111111111')
  const [submitted, setSubmitted] = React.useState(false)

  React.useEffect(() => {
    if (open) {
      setDraft(draftFromItem(item))
      setSubmitted(false)
    }
  }, [open, item])

  const issue = validateFieldPolicyDraft(draft)
  const issueMessages: Record<FieldPolicyDraftIssue, string> = {
    invalid_kind: t('access_scopes.errors.maskRuleInvalid', 'The mask rule is invalid.'),
    invalid_count: t('access_scopes.fieldPolicies.errors.keepLast', 'Keep between 1 and 8 characters.'),
    text_too_long: t('access_scopes.fieldPolicies.errors.fixedTooLong', 'The mask text can have at most 64 characters.'),
    pattern_empty: t('access_scopes.fieldPolicies.errors.patternEmpty', 'Enter a pattern.'),
    pattern_too_long: t('access_scopes.fieldPolicies.errors.patternTooLong', 'The pattern can have at most 200 characters.'),
    replacement_too_long: t('access_scopes.fieldPolicies.errors.replacementTooLong', 'The replacement can have at most 64 characters.'),
    pattern_invalid: t('access_scopes.fieldPolicies.errors.patternInvalid', 'This is not a valid regular expression.'),
    pattern_unsafe: t('access_scopes.errors.maskPatternUnsafe', 'This pattern could take too long to evaluate. Avoid nested or alternating repeats and backreferences.'),
    feature_invalid: t('access_scopes.fieldPolicies.errors.featureInvalid', 'Feature ids may contain only lowercase letters, digits and . _ : * -'),
  }
  const maskLabels: Record<FieldPolicyMaskKind, string> = {
    default: t('access_scopes.fieldPolicies.mask.default', 'Default (••••)'),
    keep_last: t('access_scopes.fieldPolicies.mask.keep_last', 'Show the last characters'),
    fixed: t('access_scopes.fieldPolicies.mask.fixed', 'Fixed text'),
    regex: t('access_scopes.fieldPolicies.mask.regex', 'Regular expression'),
  }

  const submit = () => {
    setSubmitted(true)
    if (issue || isSaving) return
    onSubmit(draft)
  }

  const update = (patch: Partial<FieldPolicyDraft>) => setDraft((current) => ({ ...current, ...patch }))
  const isDerived = item.derivedFrom !== null
  const protectsValue = draft.access === 'masked' || draft.access === 'hidden'

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!isSaving) onOpenChange(next) }}>
      <DialogContent className="sm:max-w-xl" data-testid="field-policy-dialog">
        <form
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault()
            submit()
          }}
          onKeyDown={(event) => {
            if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
              event.preventDefault()
              submit()
            }
          }}
        >
          <DialogHeader>
            <DialogTitle>{t('access_scopes.fieldPolicies.dialog.title', 'Field policy: {field}', { field: item.field })}</DialogTitle>
            <DialogDescription>
              {item.derivedFrom
                ? t('access_scopes.fieldPolicies.derivedFrom', 'Computed from {sources}. The strictest policy of the field and its sources applies.', { sources: item.derivedFrom.join(', ') })
                : t('access_scopes.fieldPolicies.dialog.description', 'Choose how users without an unlocking feature see this field of {entity}.', { entity: item.entityId })}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-1">
            <Label htmlFor="field-policy-access">{t('access_scopes.fieldPolicies.columns.access', 'Access')}</Label>
            <Select value={draft.access} onValueChange={(value) => update({ access: value as FieldPolicyAccessChoice })} disabled={isSaving}>
              <SelectTrigger id="field-policy-access" aria-label={t('access_scopes.fieldPolicies.columns.access', 'Access')} data-testid="field-policy-access">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {ACCESS_CHOICES.map((choice) => <SelectItem key={choice} value={choice}>{accessLabels[choice]}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
          {draft.access === 'masked' ? (
            <div className="space-y-3 rounded-md bg-muted/40 p-3">
              <div className="space-y-1">
                <Label htmlFor="field-policy-mask">{t('access_scopes.fieldPolicies.columns.mask', 'Mask rule')}</Label>
                <Select value={draft.maskKind} onValueChange={(value) => update({ maskKind: value as FieldPolicyMaskKind })} disabled={isSaving}>
                  <SelectTrigger id="field-policy-mask" aria-label={t('access_scopes.fieldPolicies.columns.mask', 'Mask rule')} data-testid="field-policy-mask-kind">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {MASK_KINDS.map((kind) => <SelectItem key={kind} value={kind}>{maskLabels[kind]}</SelectItem>)}
                  </SelectContent>
                </Select>
              </div>
              {draft.maskKind === 'keep_last' ? (
                <div className="space-y-1">
                  <Label htmlFor="field-policy-keep-last">{t('access_scopes.fieldPolicies.mask.keepLastCount', 'Characters to keep')}</Label>
                  <Input id="field-policy-keep-last" type="number" min={1} max={8} value={draft.keepLast} onChange={(event) => update({ keepLast: event.target.value })} disabled={isSaving} />
                </div>
              ) : null}
              {draft.maskKind === 'fixed' ? (
                <div className="space-y-1">
                  <Label htmlFor="field-policy-fixed">{t('access_scopes.fieldPolicies.mask.fixedText', 'Mask text')}</Label>
                  <Input id="field-policy-fixed" value={draft.fixedText} onChange={(event) => update({ fixedText: event.target.value })} disabled={isSaving} />
                </div>
              ) : null}
              {draft.maskKind === 'regex' ? (
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-1">
                    <Label htmlFor="field-policy-pattern">{t('access_scopes.fieldPolicies.mask.pattern', 'Pattern')}</Label>
                    <Input id="field-policy-pattern" value={draft.pattern} onChange={(event) => update({ pattern: event.target.value })} disabled={isSaving} data-testid="field-policy-pattern" />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="field-policy-replacement">{t('access_scopes.fieldPolicies.mask.replacement', 'Replacement')}</Label>
                    <Input id="field-policy-replacement" value={draft.replacement} onChange={(event) => update({ replacement: event.target.value })} disabled={isSaving} />
                  </div>
                </div>
              ) : null}
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <Label htmlFor="field-policy-sample">{t('access_scopes.fieldPolicies.preview.sample', 'Sample value')}</Label>
                  <Input id="field-policy-sample" value={sample} onChange={(event) => setSample(event.target.value)} disabled={isSaving} />
                </div>
                <div className="space-y-1">
                  <Label>{t('access_scopes.fieldPolicies.preview.result', 'Users see')}</Label>
                  <p className="rounded-md bg-muted px-3 py-2 font-mono text-sm" data-testid="field-policy-preview">
                    {issue && issue !== 'feature_invalid' ? '—' : previewMask(draft, sample)}
                  </p>
                </div>
              </div>
            </div>
          ) : null}
          {protectsValue || (draft.access === 'read_only' && !isDerived) ? (
            <div className="space-y-3">
              {protectsValue ? (
                <div className="space-y-1">
                  <Label htmlFor="field-policy-reveal">{t('access_scopes.fieldPolicies.revealFeatures', 'Additional reveal features')}</Label>
                  <Input id="field-policy-reveal" value={draft.revealFeatures} onChange={(event) => update({ revealFeatures: event.target.value })} disabled={isSaving} />
                  <p className="text-xs text-muted-foreground">
                    {t('access_scopes.fieldPolicies.builtInFeature', 'Always unlocks: {feature}', { feature: item.unlockFeatures.reveal })}
                  </p>
                </div>
              ) : null}
              {!isDerived ? (
                <div className="space-y-1">
                  <Label htmlFor="field-policy-edit">{t('access_scopes.fieldPolicies.editFeatures', 'Additional edit features')}</Label>
                  <Input id="field-policy-edit" value={draft.editFeatures} onChange={(event) => update({ editFeatures: event.target.value })} disabled={isSaving} />
                  <p className="text-xs text-muted-foreground">
                    {t('access_scopes.fieldPolicies.builtInFeature', 'Always unlocks: {feature}', { feature: item.unlockFeatures.edit })}
                  </p>
                </div>
              ) : null}
              {protectsValue && !isDerived ? (
                <SwitchField
                  label={t('access_scopes.fieldPolicies.revealRequiresAction', 'Keep masked until the user chooses Reveal')}
                  description={t('access_scopes.fieldPolicies.revealRequiresActionHint', 'Holders of a reveal feature see the mask in lists and reveal each value on demand.')}
                  checked={draft.revealRequiresAction}
                  onCheckedChange={(checked) => update({ revealRequiresAction: checked === true })}
                  disabled={isSaving}
                />
              ) : null}
            </div>
          ) : null}
          {submitted && issue ? (
            <Alert status="error" data-testid="field-policy-error">
              <AlertDescription>{issueMessages[issue]}</AlertDescription>
            </Alert>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={isSaving}>
              {t('access_scopes.fieldPolicies.dialog.cancel', 'Cancel')}
            </Button>
            <Button type="submit" disabled={isSaving} data-testid="field-policy-save">
              {t('access_scopes.fieldPolicies.dialog.save', 'Save policy')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

export default FieldPolicyDialog
