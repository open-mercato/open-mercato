"use client"

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { Button } from '@open-mercato/ui/primitives/button'
import { Label } from '@open-mercato/ui/primitives/label'
import { Tag } from '@open-mercato/ui/primitives/tag'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@open-mercato/ui/primitives/select'
import type { AccessScopeVisibilityPolicyItem } from '../data/validators'
import type { AccessScopeVisibilityPreset } from '../lib/visibility'
import { ACCESS_SCOPE_VISIBILITY_PRESETS } from '../lib/visibility'
import {
  isVisibilityDraftDirty,
  readPresetOptions,
  withReadPreset,
  writePresetOptions,
  type VisibilityPolicyDraft,
  type VisibilityPresetOption,
} from '../lib/visibilityForm'
import { useEntityLabel, usePresetLabel } from './visibilityLabels'

export const SAME_AS_READ = '__same_as_read__'

export type VisibilityPolicyCardProps = {
  item: AccessScopeVisibilityPolicyItem
  canManage: boolean
  isSaving: boolean
  onSave: (item: AccessScopeVisibilityPolicyItem, draft: VisibilityPolicyDraft) => void
}

function isPreset(value: string): value is AccessScopeVisibilityPreset {
  return (ACCESS_SCOPE_VISIBILITY_PRESETS as readonly string[]).includes(value)
}

function storedDraft(item: AccessScopeVisibilityPolicyItem): VisibilityPolicyDraft {
  return { readPreset: item.readPreset, writePreset: item.writePreset }
}

function useReasonLabel() {
  const t = useT()
  return (reason: VisibilityPresetOption['reason']): string | null => {
    if (reason === 'wider_than_read') return t('access_scopes.visibility.reason.widerThanRead', 'wider than the read rule')
    if (reason === 'no_team_source') return t('access_scopes.visibility.reason.noTeam', 'no team source')
    if (reason === 'no_hierarchy') return t('access_scopes.visibility.reason.noHierarchy', 'no reporting lines')
    return null
  }
}

export function VisibilityPolicyCard({ item, canManage, isSaving, onSave }: VisibilityPolicyCardProps) {
  const t = useT()
  const presetLabel = usePresetLabel()
  const entityLabel = useEntityLabel()
  const reasonLabel = useReasonLabel()
  const [draft, setDraft] = React.useState<VisibilityPolicyDraft>(() => storedDraft(item))

  React.useEffect(() => {
    setDraft(storedDraft(item))
  }, [item])

  const sources = { team: item.sources.team !== null, hierarchy: item.sources.hierarchy }
  const readOptions = readPresetOptions(sources)
  const writeOptions = writePresetOptions(draft.readPreset, sources)
  const dirty = isVisibilityDraftDirty(draft, storedDraft(item))
  const disabled = !canManage || isSaving
  const slug = item.entityId.replace(/[^a-z0-9]+/g, '-')

  const optionLabel = (option: VisibilityPresetOption) => {
    const reason = reasonLabel(option.reason)
    return reason ? `${presetLabel(option.value)} (${reason})` : presetLabel(option.value)
  }

  const sourceTags = [
    item.sources.owner.length > 0 ? t('access_scopes.visibility.sources.owner', 'Owner') : null,
    item.sources.assignee.length > 0 ? t('access_scopes.visibility.sources.assignee', 'Assignee') : null,
    item.sources.team === 'assignments' || (item.sources.owner.length === 0 && item.sources.assignee.length === 0)
      ? t('access_scopes.visibility.sources.assignments', 'Record assignments')
      : null,
    item.sources.team ? t('access_scopes.visibility.sources.team', 'Team') : null,
    item.sources.hierarchy ? t('access_scopes.visibility.sources.hierarchy', 'Reporting lines') : null,
    item.sources.sharing ? t('access_scopes.visibility.sources.sharing', 'Sharing') : null,
  ].filter((label): label is string => label !== null)

  return (
    <section className="space-y-4 rounded-lg border border-border p-4" data-testid={`visibility-policy-${item.entityId}`}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="space-y-1">
          <h3 className="text-sm font-semibold">{entityLabel(item.entityId)}</h3>
          <p className="text-xs text-muted-foreground">{item.entityId}</p>
        </div>
        <Tag variant={item.configured ? 'info' : 'neutral'}>
          {item.configured
            ? t('access_scopes.visibility.configured', 'Policy set')
            : t('access_scopes.visibility.notConfigured', 'Default: all records')}
        </Tag>
      </div>
      <div className="flex flex-wrap gap-2" aria-label={t('access_scopes.visibility.sourcesLabel', 'Relationship sources')}>
        {sourceTags.map((label) => <Tag key={label} variant="default">{label}</Tag>)}
      </div>
      <div className="grid gap-4 md:grid-cols-2">
        <div className="space-y-2">
          <Label htmlFor={`visibility-read-${slug}`}>{t('access_scopes.visibility.readRule', 'Who can view records')}</Label>
          <Select
            value={draft.readPreset}
            onValueChange={(value) => {
              if (isPreset(value)) setDraft((current) => withReadPreset(current, value))
            }}
            disabled={disabled}
          >
            <SelectTrigger id={`visibility-read-${slug}`} data-testid="visibility-read-preset">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {readOptions.map((option) => (
                <SelectItem key={option.value} value={option.value} disabled={option.disabled}>{optionLabel(option)}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-2">
          <Label htmlFor={`visibility-write-${slug}`}>{t('access_scopes.visibility.writeRule', 'Who can change records')}</Label>
          <Select
            value={draft.writePreset ?? SAME_AS_READ}
            onValueChange={(value) => {
              setDraft((current) => ({ ...current, writePreset: isPreset(value) ? value : null }))
            }}
            disabled={disabled}
          >
            <SelectTrigger id={`visibility-write-${slug}`} data-testid="visibility-write-preset">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={SAME_AS_READ}>{t('access_scopes.visibility.sameAsRead', 'Same as viewing')}</SelectItem>
              {writeOptions.map((option) => (
                <SelectItem
                  key={option.value}
                  value={option.value}
                  disabled={option.disabled}
                  data-testid={`visibility-write-option-${option.value}`}
                >
                  {optionLabel(option)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <p className="text-xs text-muted-foreground">
            {t('access_scopes.visibility.writeHint', 'The change rule can only be the same as or narrower than the view rule.')}
          </p>
        </div>
      </div>
      <div className="space-y-1" data-testid="visibility-broad-grants">
        <p className="text-sm font-medium">{t('access_scopes.visibility.broadGrants', 'Broad grants')}</p>
        <p className="text-xs text-muted-foreground">
          {t('access_scopes.visibility.broadGrantsHint', 'Roles holding these features skip the rule in the companies where they hold them. Companies and restrictions still apply.')}
        </p>
        <ul className="space-y-1 text-sm text-muted-foreground">
          <li>
            {item.broadGrant.read
              ? t('access_scopes.visibility.broadRead', 'View all: {feature}', { feature: item.broadGrant.read })
              : t('access_scopes.visibility.broadReadNone', 'View all: none declared')}
          </li>
          <li>
            {item.broadGrant.write
              ? t('access_scopes.visibility.broadWrite', 'Change all: {feature}', { feature: item.broadGrant.write })
              : t('access_scopes.visibility.broadWriteNone', 'Change all: none declared')}
          </li>
        </ul>
      </div>
      {canManage ? (
        <div className="flex flex-wrap justify-end gap-2">
          <Button type="button" variant="outline" onClick={() => setDraft(storedDraft(item))} disabled={!dirty || isSaving}>
            {t('access_scopes.visibility.reset', 'Discard changes')}
          </Button>
          <Button type="button" onClick={() => onSave(item, draft)} disabled={!dirty || isSaving} data-testid="visibility-save">
            {t('access_scopes.visibility.save', 'Save policy')}
          </Button>
        </div>
      ) : null}
    </section>
  )
}

export default VisibilityPolicyCard
