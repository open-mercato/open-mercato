"use client"

import * as React from 'react'
import { Plus, Trash2 } from 'lucide-react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { CollapsibleSection } from '@open-mercato/ui/backend/SectionHeader'
import { LoadingMessage, ErrorMessage } from '@open-mercato/ui/backend/detail'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { Button } from '@open-mercato/ui/primitives/button'
import { IconButton } from '@open-mercato/ui/primitives/icon-button'
import { Input } from '@open-mercato/ui/primitives/input'
import { Label } from '@open-mercato/ui/primitives/label'
import { Alert, AlertDescription } from '@open-mercato/ui/primitives/alert'
import { SegmentedControl, SegmentedControlItem } from '@open-mercato/ui/primitives/segmented-control'
import { SwitchField } from '@open-mercato/ui/primitives/switch-field'
import { Tag } from '@open-mercato/ui/primitives/tag'
import { OrganizationSelect } from '@open-mercato/core/modules/directory/components/OrganizationSelect'
import { ACCESS_SCOPE_ALL } from '../data/validators'
import {
  canEditAsSingleScopeDraft,
  createScopeRow,
  emptyScopeDraft,
  findIncompleteRestriction,
  grantsToScopeDraft,
  hasOutdatedViewOnlyScope,
  isScopeDraftUnchanged,
  parseFeaturePatterns,
  planScopeGrantWrites,
  scopeDraftToPayloads,
  viewOnlyPatterns,
  type ScopeAccessLevel,
  type ScopeDraft,
} from '../lib/scopeDraft'
import { useScopeGrants } from './useScopeGrants'
import { RestrictionsEditor } from './RestrictionsEditor'

export type LimitScopeEditorProps = {
  subjectKind: 'role_assignment' | 'role'
  subjectId: string
  roleId?: string | null
  title: string
  viewFeatures: readonly string[]
  canManage: boolean
}

const CONTEXT_ID = 'access_scopes.limit-scope'

function preventEnterSubmit(event: React.KeyboardEvent<HTMLInputElement>) {
  if (event.key === 'Enter') event.preventDefault()
}

function readErrorMessage(error: unknown): string | null {
  if (error instanceof Error && error.message.trim().length > 0 && !error.message.startsWith('[internal]')) return error.message
  return null
}

export function LimitScopeEditor({ subjectKind, subjectId, roleId = null, title, viewFeatures, canManage }: LimitScopeEditorProps) {
  const t = useT()
  const { confirm, ConfirmDialogElement } = useConfirmDialog()
  const { grants, dimensionLabels, restrictionValueLabels, isLoading, loadFailed, load, applyWrites } = useScopeGrants(subjectKind, subjectId, CONTEXT_ID, roleId)
  const fieldIdSuffix = roleId ? `${subjectId}-${roleId}` : subjectId
  const manualGrants = React.useMemo(() => grants.filter((grant) => grant.source === 'manual'), [grants])
  const managedGrants = React.useMemo(() => grants.filter((grant) => grant.source !== 'manual'), [grants])
  const [draft, setDraft] = React.useState<ScopeDraft>(emptyScopeDraft)
  const [featureText, setFeatureText] = React.useState('')
  const [isSaving, setIsSaving] = React.useState(false)

  const editableAsSingleDraft = React.useMemo(
    () => canEditAsSingleScopeDraft(manualGrants, viewFeatures),
    [manualGrants, viewFeatures],
  )
  const outdatedViewOnlyScope = React.useMemo(
    () => hasOutdatedViewOnlyScope(manualGrants, viewFeatures),
    [manualGrants, viewFeatures],
  )

  React.useEffect(() => {
    const next = grantsToScopeDraft(manualGrants, viewFeatures)
    setDraft(next)
    setFeatureText(next.featurePatterns.join(', '))
  }, [manualGrants, viewFeatures])

  const companyCount = React.useMemo(() => {
    const ids = new Set<string>()
    for (const grant of manualGrants) for (const id of grant.organizationIds ?? []) ids.add(id)
    return ids.size
  }, [manualGrants])

  const summary = manualGrants.length === 0
    ? t('access_scopes.limitScope.summary.all', 'All companies of the role')
    : companyCount > 0
      ? t('access_scopes.limitScope.summary.companies', 'Companies: {count}', { count: companyCount })
      : t('access_scopes.limitScope.summary.limited', 'Limited')

  const updateRow = React.useCallback((key: string, patch: Partial<{ organizationId: string | null; level: ScopeAccessLevel }>) => {
    setDraft((current) => ({
      ...current,
      rows: current.rows.map((row) => (row.key === key ? { ...row, ...patch } : row)),
    }))
  }, [])

  const removeRow = React.useCallback((key: string) => {
    setDraft((current) => ({ ...current, rows: current.rows.filter((row) => row.key !== key) }))
  }, [])

  const addRow = React.useCallback(() => {
    setDraft((current) => ({ ...current, rows: [...current.rows, createScopeRow(null, 'view_edit')] }))
  }, [])

  const save = React.useCallback(async (target: ScopeDraft, options?: { allowReset?: boolean }) => {
    if (!options?.allowReset && !editableAsSingleDraft) {
      flash(t('access_scopes.limitScope.multiGrantWarning', 'This subject has multiple scope grants with different rules. Manage them via the API or reset all manual limits to edit as a single scope.'), 'error')
      return
    }
    if (target.rows.some((row) => !row.organizationId)) {
      flash(t('access_scopes.limitScope.errors.companyRequired', 'Choose a company for each row, or remove empty rows.'), 'error')
      return
    }
    if (findIncompleteRestriction(target.restrictions)) {
      flash(t('access_scopes.restrictions.errors.valuesRequired', 'Choose at least one value for each restriction, or allow all values.'), 'error')
      return
    }
    const hasViewOnly = target.rows.some((row) => row.level === 'view_only' && row.organizationId)
    if (hasViewOnly && viewOnlyPatterns(viewFeatures, target.featurePatterns).length === 0) {
      flash(t('access_scopes.limitScope.errors.noViewFeatures', 'This role has no view features, so View only cannot be used.'), 'error')
      return
    }
    if (!options?.allowReset && isScopeDraftUnchanged(manualGrants, target, viewFeatures)) {
      return
    }
    const writes = planScopeGrantWrites(manualGrants, scopeDraftToPayloads(target, viewFeatures))
    if (!writes.length) return
    setIsSaving(true)
    try {
      await applyWrites(writes)
      flash(t('access_scopes.limitScope.saved', 'Scope saved.'), 'success')
      await load()
    } catch (error) {
      if (!surfaceRecordConflict(error, t, { onRefresh: () => void load() })) {
        flash(readErrorMessage(error) ?? t('access_scopes.limitScope.errors.save', 'Could not save the scope.'), 'error')
      }
    } finally {
      setIsSaving(false)
    }
  }, [applyWrites, editableAsSingleDraft, load, manualGrants, t, viewFeatures])

  const handleSave = React.useCallback(() => {
    void save({ ...draft, featurePatterns: parseFeaturePatterns(featureText) })
  }, [draft, featureText, save])

  const handleReset = React.useCallback(async () => {
    const confirmed = await confirm({
      title: t('access_scopes.limitScope.resetConfirm.title', 'Reset company scope?'),
      text: t('access_scopes.limitScope.resetConfirm.text', 'Remove all manual scope limits so the role uses all of its companies.'),
      variant: 'destructive',
    })
    if (!confirmed) return
    await save(emptyScopeDraft(), { allowReset: true })
  }, [confirm, save, t])

  const disabled = !canManage || isSaving
  const formDisabled = disabled || !editableAsSingleDraft

  return (
    <CollapsibleSection
      title={title}
      defaultCollapsed
      action={<Tag variant={manualGrants.length ? 'info' : 'neutral'} data-testid="access-scope-summary">{summary}</Tag>}
    >
      {isLoading ? (
        <LoadingMessage label={t('access_scopes.limitScope.loading', 'Loading scope…')} />
      ) : loadFailed ? (
        <ErrorMessage label={t('access_scopes.limitScope.errors.load', 'Could not load the scope.')} />
      ) : (
        <div className="space-y-4">
          <p className="text-sm text-muted-foreground">
            {t('access_scopes.limitScope.hint', 'Limit the companies this role works in. Without rows the role keeps all of its companies.')}
          </p>
          {managedGrants.length ? (
            <Alert status="information">
              <AlertDescription>
                {t('access_scopes.limitScope.managed', 'Some limits come from single sign-on or an integration and are not edited here.')}
              </AlertDescription>
            </Alert>
          ) : null}
          {!editableAsSingleDraft ? (
            <Alert status="warning" data-testid="access-scope-multi-grant-warning">
              <AlertDescription>
                {t('access_scopes.limitScope.multiGrantWarning', 'This subject has multiple scope grants with different rules. Manage them via the API or reset all manual limits to edit as a single scope.')}
              </AlertDescription>
            </Alert>
          ) : outdatedViewOnlyScope ? (
            <Alert status="information" data-testid="access-scope-outdated-view-only-notice">
              <AlertDescription>
                {t('access_scopes.limitScope.outdatedViewOnlyNotice', "This role's view permissions changed since this scope was saved. Save to refresh View only rows to match the current view permissions.")}
              </AlertDescription>
            </Alert>
          ) : null}
          <div className="space-y-2">
            {draft.rows.map((row) => (
              <div key={row.key} className="flex flex-wrap items-center gap-2" data-testid="access-scope-row">
                {row.organizationId === ACCESS_SCOPE_ALL ? (
                  <span className="text-sm">{t('access_scopes.limitScope.allCompanies', 'All companies')}</span>
                ) : (
                  <OrganizationSelect
                    value={row.organizationId}
                    onChange={(value) => updateRow(row.key, { organizationId: value })}
                    includeEmptyOption
                    emptyOptionLabel={t('access_scopes.limitScope.chooseCompany', 'Choose a company')}
                    disabled={formDisabled}
                    className="h-9 min-w-0 flex-1 rounded-md border border-input bg-control pl-2 pr-7 text-sm"
                  />
                )}
                <SegmentedControl
                  size="sm"
                  value={row.level}
                  onValueChange={(value) => updateRow(row.key, { level: value === 'view_only' ? 'view_only' : 'view_edit' })}
                  disabled={formDisabled}
                  aria-label={t('access_scopes.limitScope.levelLabel', 'Access level')}
                >
                  <SegmentedControlItem value="view_edit">{t('access_scopes.limitScope.level.viewEdit', 'View and edit')}</SegmentedControlItem>
                  <SegmentedControlItem value="view_only">{t('access_scopes.limitScope.level.viewOnly', 'View only')}</SegmentedControlItem>
                </SegmentedControl>
                {canManage ? (
                  <IconButton
                    type="button"
                    variant="ghost"
                    size="sm"
                    aria-label={t('access_scopes.limitScope.removeCompany', 'Remove company')}
                    onClick={() => removeRow(row.key)}
                    disabled={formDisabled}
                  >
                    <Trash2 className="size-4" />
                  </IconButton>
                ) : null}
              </div>
            ))}
            {canManage ? (
              <Button type="button" variant="outline" size="sm" onClick={addRow} disabled={formDisabled}>
                <Plus className="size-4" />
                {t('access_scopes.limitScope.addCompany', 'Add company')}
              </Button>
            ) : null}
          </div>
          <div className="space-y-1">
            <Label htmlFor={`access-scope-features-${fieldIdSuffix}`}>{t('access_scopes.limitScope.features', 'Limit to features')}</Label>
            <Input
              id={`access-scope-features-${fieldIdSuffix}`}
              value={featureText}
              onChange={(event) => setFeatureText(event.target.value)}
              onKeyDown={preventEnterSubmit}
              placeholder={t('access_scopes.limitScope.featuresPlaceholder', 'For example sales.*, customers.people.view')}
              disabled={formDisabled}
            />
            <p className="text-xs text-muted-foreground">
              {t('access_scopes.limitScope.featuresHint', 'Leave empty to cover every feature of the role.')}
            </p>
          </div>
          <RestrictionsEditor
            idPrefix={`access-scope-restrictions-${fieldIdSuffix}`}
            rows={draft.restrictions}
            onChange={(restrictions) => setDraft((current) => ({ ...current, restrictions }))}
            disabled={formDisabled}
            canManage={canManage && editableAsSingleDraft}
            dimensionLabels={dimensionLabels}
            restrictionValueLabels={restrictionValueLabels}
          />
          <SwitchField
            label={t('access_scopes.limitScope.includeDescendants', 'Include child companies')}
            checked={draft.includeDescendants}
            onCheckedChange={(checked) => setDraft((current) => ({ ...current, includeDescendants: checked === true }))}
            disabled={formDisabled}
          />
          <SwitchField
            label={t('access_scopes.limitScope.replacesGeneral', 'Replaces general scope')}
            description={t('access_scopes.limitScope.replacesGeneralHint', 'For the covered features, these companies replace the companies of the other roles.')}
            checked={draft.replacesGeneral}
            onCheckedChange={(checked) => setDraft((current) => ({ ...current, replacesGeneral: checked === true }))}
            disabled={formDisabled}
          />
          {canManage ? (
            <div className="flex flex-wrap justify-end gap-2">
              {manualGrants.length ? (
                <Button type="button" variant="outline" onClick={() => void handleReset()} disabled={disabled}>
                  {t('access_scopes.limitScope.reset', 'Use all companies of the role')}
                </Button>
              ) : null}
              <Button type="button" onClick={handleSave} disabled={formDisabled}>
                {t('access_scopes.limitScope.save', 'Save scope')}
              </Button>
            </div>
          ) : null}
        </div>
      )}
      {ConfirmDialogElement}
    </CollapsibleSection>
  )
}

export default LimitScopeEditor
