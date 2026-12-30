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
import { EmptyState } from '@open-mercato/ui/primitives/empty-state'
import { IconButton } from '@open-mercato/ui/primitives/icon-button'
import { Input } from '@open-mercato/ui/primitives/input'
import { Label } from '@open-mercato/ui/primitives/label'
import { SwitchField } from '@open-mercato/ui/primitives/switch-field'
import { OrganizationSelect } from '@open-mercato/core/modules/directory/components/OrganizationSelect'
import { ACCESS_SCOPE_ALL } from '../data/validators'
import {
  findIncompleteRestriction,
  parseFeaturePatterns,
  restrictionsToRows,
  rowsToRestrictions,
  type ScopeGrantRecord,
  type ScopeGrantWrite,
  type ScopeRestrictionRow,
} from '../lib/scopeDraft'
import { useScopeGrants } from './useScopeGrants'
import { RestrictionsEditor } from './RestrictionsEditor'

type UserGrantDraft = {
  key: string
  grant: ScopeGrantRecord | null
  featureText: string
  organizationIds: Array<string | null>
  includeDescendants: boolean
  replacesGeneral: boolean
  restrictions: ScopeRestrictionRow[]
}

const CONTEXT_ID = 'access_scopes.user-scoped-grants'

let draftSequence = 0

function nextKey(): string {
  draftSequence += 1
  return `user-grant-${draftSequence}`
}

function toDraft(grant: ScopeGrantRecord): UserGrantDraft {
  return {
    key: grant.id,
    grant,
    featureText: (grant.featurePatterns ?? []).join(', '),
    organizationIds: [...(grant.organizationIds ?? [])],
    includeDescendants: grant.includeDescendants,
    replacesGeneral: grant.replacesGeneral,
    restrictions: restrictionsToRows(grant.restrictions),
  }
}

function preventEnterSubmit(event: React.KeyboardEvent<HTMLInputElement>) {
  if (event.key === 'Enter') event.preventDefault()
}

function readErrorMessage(error: unknown): string | null {
  if (error instanceof Error && error.message.trim().length > 0 && !error.message.startsWith('[internal]')) return error.message
  return null
}

function normalizeRestrictionRowsForCompare(rows: readonly ScopeRestrictionRow[]): Array<{ code: string; mode: string; values: string[] }> {
  return rows.map((row) => ({ code: row.code, mode: row.mode, values: [...row.values] }))
}

function isDraftClean(draft: UserGrantDraft): boolean {
  if (!draft.grant) return false
  const baseline = toDraft(draft.grant)
  return draft.featureText === baseline.featureText
    && draft.includeDescendants === baseline.includeDescendants
    && draft.replacesGeneral === baseline.replacesGeneral
    && JSON.stringify(draft.organizationIds) === JSON.stringify(baseline.organizationIds)
    && JSON.stringify(normalizeRestrictionRowsForCompare(draft.restrictions))
      === JSON.stringify(normalizeRestrictionRowsForCompare(baseline.restrictions))
}

export function UserScopedGrantsEditor({ userId, canManage }: { userId: string; canManage: boolean }) {
  const t = useT()
  const { confirm, ConfirmDialogElement } = useConfirmDialog()
  const { grants, dimensionLabels, restrictionValueLabels, isLoading, loadFailed, load, applyWrites } = useScopeGrants('user', userId, CONTEXT_ID)
  const [drafts, setDrafts] = React.useState<UserGrantDraft[]>([])
  const [savingKey, setSavingKey] = React.useState<string | null>(null)
  const settledKeyRef = React.useRef<string | null>(null)
  const loadedUserIdRef = React.useRef(userId)

  React.useEffect(() => {
    const serverDrafts = grants.filter((grant) => grant.source === 'manual').map(toDraft)
    const settledKey = settledKeyRef.current
    settledKeyRef.current = null
    if (loadedUserIdRef.current !== userId) {
      loadedUserIdRef.current = userId
      setDrafts(serverDrafts)
      return
    }
    setDrafts((current) => {
      if (current.length === 0) return serverDrafts
      const existingByKey = new Map(current.map((draft) => [draft.key, draft]))
      const merged = serverDrafts.map((serverDraft) => {
        const local = existingByKey.get(serverDraft.key)
        if (!local || local.key === settledKey || isDraftClean(local)) return serverDraft
        return local
      })
      const unsavedNew = current.filter((draft) => draft.grant === null && draft.key !== settledKey)
      return [...merged, ...unsavedNew]
    })
  }, [grants, userId])

  const patch = React.useCallback((key: string, update: (draft: UserGrantDraft) => UserGrantDraft) => {
    setDrafts((current) => current.map((draft) => (draft.key === key ? update(draft) : draft)))
  }, [])

  const run = React.useCallback(async (key: string, writes: ScopeGrantWrite[]) => {
    if (savingKey !== null) return
    setSavingKey(key)
    try {
      await applyWrites(writes)
      settledKeyRef.current = key
      flash(t('access_scopes.limitScope.saved', 'Scope saved.'), 'success')
      await load()
    } catch (error) {
      if (!surfaceRecordConflict(error, t, {
        onRefresh: () => {
          settledKeyRef.current = key
          void load()
        },
      })) {
        flash(readErrorMessage(error) ?? t('access_scopes.limitScope.errors.save', 'Could not save the scope.'), 'error')
      }
    } finally {
      setSavingKey(null)
    }
  }, [applyWrites, load, savingKey, t])

  const saveDraft = React.useCallback((draft: UserGrantDraft) => {
    const featurePatterns = parseFeaturePatterns(draft.featureText)
    if (!featurePatterns.length) {
      flash(t('access_scopes.userGrants.errors.featuresRequired', 'Enter at least one feature.'), 'error')
      return
    }
    if (draft.organizationIds.some((id) => !id)) {
      flash(t('access_scopes.limitScope.errors.companyRequired', 'Choose a company for each row, or remove empty rows.'), 'error')
      return
    }
    if (findIncompleteRestriction(draft.restrictions)) {
      flash(t('access_scopes.restrictions.errors.valuesRequired', 'Choose at least one value for each restriction, or allow all values.'), 'error')
      return
    }
    const organizationIds = Array.from(new Set(draft.organizationIds.filter((id): id is string => Boolean(id))))
    const payload = {
      level: 'view_edit' as const,
      featurePatterns,
      organizationIds: organizationIds.length ? organizationIds : null,
      includeDescendants: draft.includeDescendants,
      replacesGeneral: draft.replacesGeneral,
      restrictions: rowsToRestrictions(draft.restrictions),
    }
    void run(draft.key, [draft.grant ? { kind: 'update', grant: draft.grant, payload } : { kind: 'create', payload }])
  }, [run, t])

  const removeDraft = React.useCallback(async (draft: UserGrantDraft) => {
    if (!draft.grant) {
      setDrafts((current) => current.filter((entry) => entry.key !== draft.key))
      return
    }
    const confirmed = await confirm({
      title: t('access_scopes.userGrants.removeConfirm.title', 'Remove user scoped grant?'),
      text: t('access_scopes.userGrants.removeConfirm.text', 'The extra features and restrictions in this grant will no longer apply.'),
      variant: 'destructive',
    })
    if (!confirmed) return
    await run(draft.key, [{ kind: 'delete', grant: draft.grant }])
  }, [confirm, run, t])

  return (
    <CollapsibleSection title={t('access_scopes.userGrants.title', 'Advanced: user scoped grants')} defaultCollapsed>
      {isLoading ? (
        <LoadingMessage label={t('access_scopes.limitScope.loading', 'Loading scope…')} />
      ) : loadFailed ? (
        <ErrorMessage label={t('access_scopes.limitScope.errors.load', 'Could not load the scope.')} />
      ) : (
        <div className="space-y-4">
          <p className="text-sm text-muted-foreground">
            {t('access_scopes.userGrants.hint', 'Give this user extra features in chosen companies, on top of their roles.')}
          </p>
          {drafts.length === 0 ? (
            <EmptyState size="sm" title={t('access_scopes.userGrants.empty', 'No user scoped grants.')} />
          ) : null}
          {drafts.map((draft) => {
            const disabled = !canManage || savingKey !== null
            return (
              <div key={draft.key} className="space-y-3 rounded-md border border-border p-3" data-testid="access-scope-user-grant">
                <div className="space-y-1">
                  <Label htmlFor={`access-scope-user-features-${draft.key}`}>{t('access_scopes.userGrants.features', 'Features')}</Label>
                  <Input
                    id={`access-scope-user-features-${draft.key}`}
                    value={draft.featureText}
                    onChange={(event) => {
                      const value = event.target.value
                      patch(draft.key, (current) => ({ ...current, featureText: value }))
                    }}
                    onKeyDown={preventEnterSubmit}
                    placeholder={t('access_scopes.limitScope.featuresPlaceholder', 'For example sales.*, customers.people.view')}
                    disabled={disabled}
                  />
                </div>
                <div className="space-y-2">
                  <Label>{t('access_scopes.userGrants.companies', 'Companies')}</Label>
                  {draft.organizationIds.map((organizationId, index) => (
                    <div key={`${draft.key}-${index}`} className="flex items-center gap-2">
                      {organizationId === ACCESS_SCOPE_ALL ? (
                        <span className="flex-1 text-sm">{t('access_scopes.limitScope.allCompanies', 'All companies')}</span>
                      ) : (
                        <OrganizationSelect
                          value={organizationId}
                          onChange={(value) => patch(draft.key, (current) => ({
                            ...current,
                            organizationIds: current.organizationIds.map((id, position) => (position === index ? value : id)),
                          }))}
                          includeEmptyOption
                          emptyOptionLabel={t('access_scopes.limitScope.chooseCompany', 'Choose a company')}
                          disabled={disabled}
                          className="h-9 min-w-0 flex-1 rounded-md border border-input bg-control pl-2 pr-7 text-sm"
                        />
                      )}
                      {canManage ? (
                        <IconButton
                          type="button"
                          variant="ghost"
                          size="sm"
                          aria-label={t('access_scopes.limitScope.removeCompany', 'Remove company')}
                          onClick={() => patch(draft.key, (current) => ({
                            ...current,
                            organizationIds: current.organizationIds.filter((_, position) => position !== index),
                          }))}
                          disabled={disabled}
                        >
                          <Trash2 className="size-4" />
                        </IconButton>
                      ) : null}
                    </div>
                  ))}
                  {canManage ? (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => patch(draft.key, (current) => ({ ...current, organizationIds: [...current.organizationIds, null] }))}
                      disabled={disabled}
                    >
                      <Plus className="size-4" />
                      {t('access_scopes.limitScope.addCompany', 'Add company')}
                    </Button>
                  ) : null}
                  <p className="text-xs text-muted-foreground">
                    {t('access_scopes.userGrants.companiesHint', 'Without companies the grant uses the companies of the user roles.')}
                  </p>
                </div>
                <RestrictionsEditor
                  idPrefix={`access-scope-user-restrictions-${draft.key}`}
                  rows={draft.restrictions}
                  onChange={(restrictions) => patch(draft.key, (current) => ({ ...current, restrictions }))}
                  disabled={disabled}
                  canManage={canManage}
                  dimensionLabels={dimensionLabels}
                  restrictionValueLabels={restrictionValueLabels}
                />
                <SwitchField
                  label={t('access_scopes.limitScope.includeDescendants', 'Include child companies')}
                  checked={draft.includeDescendants}
                  onCheckedChange={(checked) => patch(draft.key, (current) => ({ ...current, includeDescendants: checked === true }))}
                  disabled={disabled}
                />
                <SwitchField
                  label={t('access_scopes.limitScope.replacesGeneral', 'Replaces general scope')}
                  checked={draft.replacesGeneral}
                  onCheckedChange={(checked) => patch(draft.key, (current) => ({ ...current, replacesGeneral: checked === true }))}
                  disabled={disabled}
                />
                {canManage ? (
                  <div className="flex justify-end gap-2">
                    <Button type="button" variant="outline" onClick={() => void removeDraft(draft)} disabled={disabled}>
                      {t('access_scopes.userGrants.remove', 'Remove grant')}
                    </Button>
                    <Button type="button" onClick={() => saveDraft(draft)} disabled={disabled}>
                      {t('access_scopes.limitScope.save', 'Save scope')}
                    </Button>
                  </div>
                ) : null}
              </div>
            )
          })}
          {canManage ? (
            <Button
              type="button"
              variant="outline"
              disabled={savingKey !== null}
              onClick={() => setDrafts((current) => [
                ...current,
                { key: nextKey(), grant: null, featureText: '', organizationIds: [], includeDescendants: false, replacesGeneral: false, restrictions: [] },
              ])}
            >
              <Plus className="size-4" />
              {t('access_scopes.userGrants.add', 'Add user scoped grant')}
            </Button>
          ) : null}
        </div>
      )}
      {ConfirmDialogElement}
    </CollapsibleSection>
  )
}

export default UserScopedGrantsEditor
