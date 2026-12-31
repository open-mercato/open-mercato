"use client"

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import type { ParameterDef, ReportDefinition } from '@open-mercato/shared/modules/reports/dsl'
import { Button } from '@open-mercato/ui/primitives/button'
import { IconButton } from '@open-mercato/ui/primitives/icon-button'
import { Input } from '@open-mercato/ui/primitives/input'
import { Label } from '@open-mercato/ui/primitives/label'
import { SearchInput } from '@open-mercato/ui/primitives/search-input'
import { SwitchField } from '@open-mercato/ui/primitives/switch-field'
import { Alert, AlertDescription } from '@open-mercato/ui/primitives/alert'
import { SegmentedControl, SegmentedControlItem } from '@open-mercato/ui/primitives/segmented-control'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@open-mercato/ui/primitives/select'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@open-mercato/ui/primitives/dialog'
import { apiCall, readApiResultOrThrow, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { Plus, Trash2 } from 'lucide-react'
import {
  EMBED_CUSTOM_FIELD_PREFIX,
  EMBED_SIZES,
  draftsToBindings,
  findUnindexedBindingFields,
  readParameterDefs,
  suggestBindingDraft,
  validateEmbedConfig,
  type EmbedBindingDraft,
  type EmbedConfigIssue,
  type EmbedHostSpot,
  type EmbedSize,
} from '../../../lib/embed-spots'
import { EMBED_CONDITION_OPS, type EmbedConditionOp } from '../../../lib/embed-visibility'
import {
  buildEmbedSavePayload,
  buildVisibility,
  conditionOpTakesValue,
  conditionToDraft,
  type ConditionDraft,
} from '../../../lib/embed-configurator'
import type { EmbedRenderItem } from '../../../lib/embed-render'
import { ParameterValueInput, parameterLabel } from './ParameterValueInput'
import { EmbedCard } from './widget.client'

type ArtifactType = 'report' | 'dashboard'

type ArtifactOption = {
  id: string
  name: string
  type: ArtifactType
  parameters: ParameterDef[]
  datasetId: string | null
  definition: ReportDefinition | null
}

type ArtifactListItem = { id: string; name: string; parameters?: unknown; datasetId?: string; definition?: ReportDefinition | null }

type DatasetIndexInfo = { large: boolean; indexedFields: string[] }

const CUSTOM_FIELD_OPTION = '__custom_field__'

export type EmbedConfiguratorDialogProps = {
  open: boolean
  host: EmbedHostSpot
  hostData: unknown
  /** Embed being edited; `null` creates a new one. */
  embed: EmbedRenderItem | null
  onClose: () => void
  onSaved: () => void
}

function toOptions(items: ArtifactListItem[] | undefined, type: ArtifactType): ArtifactOption[] {
  return (items ?? []).map((item) => ({
    id: item.id,
    name: item.name,
    type,
    parameters: readParameterDefs(item.parameters),
    datasetId: item.datasetId ?? null,
    definition: item.definition ?? null,
  }))
}

/**
 * "Customise analytics" dialog on a record page (record-page embeds spec §2):
 * pick a report or dashboard, map its parameters to fields of this record or
 * fixed values, choose size / collapsed default / title, set
 * visibility rules, and preview against the current record. Saves through the
 * embed commands (undoable). Cmd/Ctrl+Enter saves, Escape cancels.
 */
export function EmbedConfiguratorDialog({ open, host, hostData, embed, onClose, onSaved }: EmbedConfiguratorDialogProps) {
  const t = useT()
  const { runMutation } = useGuardedMutation<Record<string, unknown>>({ contextId: 'reports.embed.record-configurator' })
  const { confirm, ConfirmDialogElement } = useConfirmDialog()

  const [artifacts, setArtifacts] = React.useState<ArtifactOption[]>([])
  /** Every option seen so far (search results and the edited embed's artifact), so a selection survives a new search. */
  const [knownArtifacts, setKnownArtifacts] = React.useState<Record<string, ArtifactOption>>({})
  const [loading, setLoading] = React.useState(true)
  const [search, setSearch] = React.useState('')
  const [artifactType, setArtifactType] = React.useState<ArtifactType>(embed?.artifactType ?? 'report')
  const [artifactId, setArtifactId] = React.useState<string>(embed?.artifactId ?? '')
  const [drafts, setDrafts] = React.useState<Record<string, EmbedBindingDraft>>({})
  const [title, setTitle] = React.useState(embed?.displayTitle ?? '')
  const [size, setSize] = React.useState<EmbedSize>(embed?.size ?? 'normal')
  const [collapsed, setCollapsed] = React.useState(embed?.collapsed ?? false)
  const [collapsedTouched, setCollapsedTouched] = React.useState(Boolean(embed))
  const [requiredFeatures, setRequiredFeatures] = React.useState('')
  const [condition, setCondition] = React.useState<ConditionDraft>(() => conditionToDraft(embed?.condition))
  const [datasetInfo, setDatasetInfo] = React.useState<DatasetIndexInfo | null>(null)
  const [isSaving, setIsSaving] = React.useState(false)
  const [serverIssues, setServerIssues] = React.useState<EmbedConfigIssue[]>([])

  React.useEffect(() => {
    if (!embed) return
    let cancelled = false
    apiCall<{ items?: Array<{ visibility?: { requiredFeatures?: string[] } | null }> }>(
      `/api/reports/embeds?id=${encodeURIComponent(embed.id)}&pageSize=1`,
      undefined,
      { fallback: { items: [] } },
    ).then((call) => {
      if (cancelled || !call.ok) return
      const features = call.result?.items?.[0]?.visibility?.requiredFeatures ?? []
      setRequiredFeatures(features.join(', '))
    }).catch(() => undefined)
    return () => { cancelled = true }
  }, [embed])

  const rememberArtifacts = React.useCallback((options: ArtifactOption[]) => {
    if (!options.length) return
    setKnownArtifacts((prev) => {
      const next = { ...prev }
      for (const option of options) next[`${option.type}:${option.id}`] = option
      return next
    })
  }, [])

  // Name search runs on the server: a tenant can have far more reports than one page.
  React.useEffect(() => {
    let cancelled = false
    setLoading(true)
    const query = search.trim()
    const params = `pageSize=50${query ? `&q=${encodeURIComponent(query)}` : ''}`
    const timer = setTimeout(() => {
      Promise.all([
        apiCall<{ items?: ArtifactListItem[] }>(`/api/reports/reports?${params}`, undefined, { fallback: { items: [] } }),
        apiCall<{ items?: ArtifactListItem[] }>(`/api/reports/dashboards?${params}`, undefined, { fallback: { items: [] } }),
      ]).then(([reportsCall, dashboardsCall]) => {
        if (cancelled) return
        const options = [
          ...toOptions(reportsCall.ok ? reportsCall.result?.items : [], 'report'),
          ...toOptions(dashboardsCall.ok ? dashboardsCall.result?.items : [], 'dashboard'),
        ]
        setArtifacts(options)
        rememberArtifacts(options)
      }).catch(() => undefined).finally(() => {
        if (!cancelled) setLoading(false)
      })
    }, query ? 250 : 0)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [search, rememberArtifacts])

  // The edited embed's artifact may not be on the first page of results.
  React.useEffect(() => {
    if (!embed) return
    let cancelled = false
    const path = embed.artifactType === 'dashboard' ? '/api/reports/dashboards' : '/api/reports/reports'
    apiCall<{ items?: ArtifactListItem[] }>(`${path}?id=${encodeURIComponent(embed.artifactId)}&pageSize=1`, undefined, { fallback: { items: [] } })
      .then((call) => {
        if (!cancelled && call.ok) rememberArtifacts(toOptions(call.result?.items, embed.artifactType))
      })
      .catch(() => undefined)
    return () => { cancelled = true }
  }, [embed, rememberArtifacts])

  const artifact = knownArtifacts[`${artifactType}:${artifactId}`]

  React.useEffect(() => {
    if (!artifact) return
    setDrafts((prev) => {
      const next: Record<string, EmbedBindingDraft> = {}
      for (const param of artifact.parameters) {
        const existing = embed?.artifactId === artifact.id ? embed.paramBindings[param.key] : undefined
        next[param.key] = prev[param.key] ?? suggestBindingDraft(host, param, existing)
      }
      return next
    })
  }, [artifact, embed, host])

  React.useEffect(() => {
    if (!artifact?.datasetId) {
      setDatasetInfo(null)
      return
    }
    let cancelled = false
    apiCall<{ large?: boolean; indexedFields?: string[] }>(`/api/reports/datasets/${encodeURIComponent(artifact.datasetId)}`, undefined, { fallback: {} })
      .then((call) => {
        if (cancelled || !call.ok) return
        setDatasetInfo({ large: call.result?.large === true, indexedFields: call.result?.indexedFields ?? [] })
      })
      .catch(() => undefined)
    return () => { cancelled = true }
  }, [artifact?.datasetId])

  const bindings = React.useMemo(() => draftsToBindings(drafts), [drafts])
  const unindexed = React.useMemo(
    () => findUnindexedBindingFields(artifact?.definition ?? null, datasetInfo, bindings),
    [artifact?.definition, bindings, datasetInfo],
  )
  React.useEffect(() => {
    if (unindexed.length > 0 && !collapsedTouched) setCollapsed(true)
  }, [collapsedTouched, unindexed.length])

  const visibility = React.useMemo(() => buildVisibility(requiredFeatures, condition), [condition, requiredFeatures])
  const issues = React.useMemo(() => {
    if (!artifact) return []
    return validateEmbedConfig({
      hosts: [host],
      hostSpotId: host.spotId,
      paramBindings: bindings,
      parameters: artifact.parameters,
      placement: 'bottom',
      condition: visibility?.condition ?? null,
    })
  }, [artifact, bindings, host, visibility?.condition])
  const allIssues = [...issues, ...serverIssues]

  const issueMessage = React.useCallback(
    (issue: EmbedConfigIssue) => t(`reports.embeds.validation.${issue.code}`, issue.message, { param: issue.param ?? '' }),
    [t],
  )

  const handleSave = React.useCallback(async () => {
    if (!artifact || issues.length > 0 || isSaving) return
    setIsSaving(true)
    setServerIssues([])
    const payload = buildEmbedSavePayload({
      id: embed?.id ?? null,
      hostSpotId: host.spotId,
      artifactType: artifact.type,
      artifactId: artifact.id,
      paramBindings: bindings,
      displayTitle: title,
      placement: 'bottom',
      size,
      collapsed,
      visibility,
    })
    try {
      await runMutation({
        operation: () => withScopedApiRequestHeaders(buildOptimisticLockHeader(embed?.updatedAt ?? null), () =>
          readApiResultOrThrow<{ id?: string; ok?: boolean }>('/api/reports/embeds', {
            method: embed ? 'PUT' : 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload),
          })),
        context: { formId: 'reports.embed.record-configurator', resourceKind: 'reports.embed', resourceId: embed?.id },
        mutationPayload: payload,
      })
      flash(embed ? t('reports.embeds.configurator.success.update', 'Embed saved.') : t('reports.embeds.new.success', 'Embed created.'), 'success')
      onSaved()
    } catch (err) {
      if (surfaceRecordConflict(err, t)) return
      const reported = err && typeof err === 'object' && 'issues' in err ? (err as { issues?: unknown }).issues : undefined
      if (Array.isArray(reported)) setServerIssues(reported as EmbedConfigIssue[])
      flash(err instanceof Error && err.message ? err.message : t('reports.embeds.new.error.create', 'Failed to create embed.'), 'error')
    } finally {
      setIsSaving(false)
    }
  }, [artifact, bindings, collapsed, embed, host.spotId, isSaving, issues.length, onSaved, runMutation, size, t, title, visibility])

  const handleDelete = React.useCallback(async () => {
    if (!embed) return
    const confirmed = await confirm({ title: t('reports.embed.configurator.deleteConfirm', 'Remove this embed from the page?'), variant: 'destructive' })
    if (!confirmed) return
    try {
      await runMutation({
        operation: () => withScopedApiRequestHeaders(buildOptimisticLockHeader(embed.updatedAt), () =>
          readApiResultOrThrow(`/api/reports/embeds?id=${encodeURIComponent(embed.id)}`, { method: 'DELETE' })),
        context: { formId: 'reports.embed.record-configurator', resourceKind: 'reports.embed', resourceId: embed.id },
        mutationPayload: { id: embed.id },
      })
      flash(t('reports.embed.configurator.deleted', 'Embed removed.'), 'success')
      onSaved()
    } catch (err) {
      if (surfaceRecordConflict(err, t)) return
      flash(err instanceof Error && err.message ? err.message : t('reports.embed.configurator.deleteError', 'Failed to remove the embed.'), 'error')
    }
  }, [confirm, embed, onSaved, runMutation, t])

  const filtered = artifacts.filter((option) => option.type === artifactType)

  const fieldOptions = host.fields

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) onClose() }}>
      <DialogContent
        className="sm:max-w-4xl"
        onKeyDown={(event) => {
          if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
            event.preventDefault()
            void handleSave()
          }
        }}
        data-testid="reports-embed-configurator"
      >
        <DialogHeader>
          <DialogTitle>
            {embed ? t('reports.embed.configurator.editTitle', 'Edit analytics card') : t('reports.embed.configurator.title', 'Add analytics to this page')}
          </DialogTitle>
          <DialogDescription>
            {t('reports.embed.configurator.description', 'Shown on every {page} record to users allowed to see it.', { page: t(host.labelKey, host.label) })}
          </DialogDescription>
        </DialogHeader>
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
          <div className="space-y-5">
            <section className="space-y-2">
              <SegmentedControl
                value={artifactType}
                onValueChange={(value) => {
                  setArtifactType(value as ArtifactType)
                  setArtifactId('')
                  setDrafts({})
                }}
                aria-label={t('reports.embed.configurator.artifactType', 'Artifact type')}
              >
                <SegmentedControlItem value="report">{t('reports.embed.artifactTypeReport', 'Report')}</SegmentedControlItem>
                <SegmentedControlItem value="dashboard">{t('reports.embed.artifactTypeDashboard', 'Dashboard')}</SegmentedControlItem>
              </SegmentedControl>
              <SearchInput
                value={search}
                onChange={setSearch}
                placeholder={t('reports.embed.configurator.search', 'Search by name')}
                aria-label={t('reports.embed.configurator.search', 'Search by name')}
              />
              <ul className="max-h-48 space-y-1 overflow-y-auto rounded-md border border-border p-1" role="listbox" data-testid="reports-embed-artifact-picker">
                {loading ? (
                  <li className="px-2 py-1 text-sm text-muted-foreground">{t('reports.embeds.configurator.loading', 'Loading…')}</li>
                ) : filtered.length === 0 ? (
                  <li className="px-2 py-1 text-sm text-muted-foreground">{t('reports.embed.configurator.noArtifacts', 'Nothing matches.')}</li>
                ) : (
                  filtered.map((option) => (
                    <li key={option.id}>
                      <Button
                        type="button"
                        variant={option.id === artifactId ? 'secondary' : 'ghost'}
                        size="sm"
                        className="w-full justify-start"
                        role="option"
                        aria-selected={option.id === artifactId}
                        onClick={() => {
                          setArtifactId(option.id)
                          setDrafts({})
                          setServerIssues([])
                        }}
                      >
                        <span className="truncate">{option.name}</span>
                      </Button>
                    </li>
                  ))
                )}
              </ul>
            </section>

            {artifact ? (
              <section className="space-y-2">
                <h4 className="text-sm font-semibold">{t('reports.embeds.configurator.parameters.title', 'Parameters')}</h4>
                {artifact.parameters.length === 0 ? (
                  <p className="text-sm text-muted-foreground">{t('reports.embeds.configurator.parameters.none', 'This artifact declares no parameters.')}</p>
                ) : (
                  <ul className="space-y-2">
                    {artifact.parameters.map((param) => (
                      <BindingRow
                        key={param.key}
                        param={param}
                        host={host}
                        draft={drafts[param.key] ?? { source: 'none' }}
                        issues={allIssues.filter((issue) => issue.param === param.key)}
                        issueMessage={issueMessage}
                        onChange={(next) => setDrafts((prev) => ({ ...prev, [param.key]: next }))}
                      />
                    ))}
                  </ul>
                )}
                {unindexed.length > 0 ? (
                  <Alert status="warning" size="sm" data-testid="reports-embed-index-guard">
                    <AlertDescription>
                      {t('reports.embed.configurator.indexGuard', 'This report filters a large dataset on {fields}, which is not indexed. The card starts collapsed so record pages stay fast.', { fields: unindexed.join(', ') })}
                    </AlertDescription>
                  </Alert>
                ) : null}
              </section>
            ) : null}

            <section className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <Label htmlFor="reports-embed-title">{t('reports.embeds.new.fields.displayTitle', 'Display title')}</Label>
                <Input id="reports-embed-title" value={title} onChange={(event) => setTitle(event.target.value)} placeholder={artifact?.name ?? ''} />
              </div>
              <div className="space-y-1">
                <Label>{t('reports.embed.configurator.size', 'Size')}</Label>
                <SegmentedControl value={size} onValueChange={(value) => setSize(value as EmbedSize)} aria-label={t('reports.embed.configurator.size', 'Size')}>
                  {EMBED_SIZES.map((value) => (
                    <SegmentedControlItem key={value} value={value}>{t(`reports.embed.size.${value}`, value)}</SegmentedControlItem>
                  ))}
                </SegmentedControl>
              </div>
              <SwitchField
                label={t('reports.embed.configurator.collapsed', 'Collapsed by default')}
                checked={collapsed}
                onCheckedChange={(checked) => {
                  setCollapsedTouched(true)
                  setCollapsed(checked === true)
                }}
              />
            </section>

            <section className="space-y-2">
              <h4 className="text-sm font-semibold">{t('reports.embed.configurator.visibility', 'Visibility')}</h4>
              <div className="space-y-1">
                <Label htmlFor="reports-embed-features">{t('reports.embed.configurator.requiredFeatures', 'Required features (comma separated)')}</Label>
                <Input
                  id="reports-embed-features"
                  value={requiredFeatures}
                  onChange={(event) => setRequiredFeatures(event.target.value)}
                  placeholder="sales.orders.view"
                />
              </div>
              <ConditionEditor value={condition} onChange={setCondition} fieldOptions={fieldOptions} allowsCustomFields={host.allowsCustomFields} />
              {allIssues.filter((issue) => issue.code === 'unknown_condition_field' || issue.code === 'unsupported_placement').map((issue) => (
                <p key={`${issue.code}-${issue.message}`} className="text-xs text-status-error-text">{issueMessage(issue)}</p>
              ))}
            </section>
          </div>

          <div className="space-y-2">
            <h4 className="text-sm font-semibold">{t('reports.embeds.configurator.preview.title', 'Preview')}</h4>
            {artifact && issues.length === 0 ? (
              <EmbedCard
                key={`${artifact.type}:${artifact.id}:${JSON.stringify(bindings)}:${size}`}
                artifactType={artifact.type}
                artifactId={artifact.id}
                paramBindings={bindings}
                displayTitle={title.trim() || null}
                hostData={hostData}
                preloaded={{ name: artifact.name, definition: artifact.definition }}
                size={size}
              />
            ) : (
              <p className="text-sm text-muted-foreground">
                {artifact
                  ? t('reports.embeds.configurator.preview.fixParameters', 'Fix the parameters to see a preview.')
                  : t('reports.embeds.configurator.preview.pickArtifact', 'Pick a report or dashboard to see a preview.')}
              </p>
            )}
          </div>
        </div>
        <DialogFooter className="flex-wrap gap-2 sm:justify-between">
          <div>
            {embed ? (
              <Button type="button" variant="ghost" onClick={() => void handleDelete()} disabled={isSaving}>
                <Trash2 className="size-4" aria-hidden />
                <span>{t('reports.embed.configurator.delete', 'Remove')}</span>
              </Button>
            ) : null}
          </div>
          <div className="flex gap-2">
            <Button type="button" variant="outline" onClick={onClose}>{t('reports.embeds.configurator.cancel', 'Cancel')}</Button>
            <Button type="button" onClick={() => void handleSave()} disabled={!artifact || issues.length > 0 || isSaving} data-testid="reports-embed-configurator-save">
              {isSaving ? t('reports.embeds.configurator.saving', 'Saving…') : t('reports.embeds.configurator.save', 'Save')}
            </Button>
          </div>
        </DialogFooter>
        {ConfirmDialogElement}
      </DialogContent>
    </Dialog>
  )
}

type FieldPickerProps = {
  value: string
  fieldOptions: EmbedHostSpot['fields']
  allowsCustomFields: boolean
  onChange: (path: string) => void
  ariaLabel: string
}

function FieldPicker({ value, fieldOptions, allowsCustomFields, onChange, ariaLabel }: FieldPickerProps) {
  const t = useT()
  const isCustom = value.startsWith(EMBED_CUSTOM_FIELD_PREFIX)
  return (
    <div className="flex gap-2">
      <Select
        value={isCustom ? CUSTOM_FIELD_OPTION : value || undefined}
        onValueChange={(next) => onChange(next === CUSTOM_FIELD_OPTION ? EMBED_CUSTOM_FIELD_PREFIX : next)}
      >
        <SelectTrigger aria-label={ariaLabel}>
          <SelectValue placeholder={t('reports.embeds.configurator.parameters.pickField', 'Pick a field of the record')} />
        </SelectTrigger>
        <SelectContent>
          {fieldOptions.map((field) => (
            <SelectItem key={field.path} value={field.path}>{t(field.labelKey, field.label)}</SelectItem>
          ))}
          {allowsCustomFields ? (
            <SelectItem value={CUSTOM_FIELD_OPTION}>{t('reports.embed.configurator.customField', 'Custom field…')}</SelectItem>
          ) : null}
        </SelectContent>
      </Select>
      {isCustom ? (
        <Input
          value={value.slice(EMBED_CUSTOM_FIELD_PREFIX.length)}
          onChange={(event) => onChange(`${EMBED_CUSTOM_FIELD_PREFIX}${event.target.value.trim()}`)}
          placeholder={t('reports.embed.configurator.customFieldKey', 'Field key')}
          aria-label={t('reports.embed.configurator.customFieldKey', 'Field key')}
        />
      ) : null}
    </div>
  )
}

type BindingRowProps = {
  param: ParameterDef
  host: EmbedHostSpot
  draft: EmbedBindingDraft
  issues: EmbedConfigIssue[]
  issueMessage: (issue: EmbedConfigIssue) => string
  onChange: (draft: EmbedBindingDraft) => void
}

function BindingRow({ param, host, draft, issues, issueMessage, onChange }: BindingRowProps) {
  const t = useT()
  return (
    <li className="space-y-2 rounded-md border border-border/60 bg-background p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="text-sm font-medium text-foreground">{parameterLabel(param, t)}</span>
          {param.required ? (
            <span className="text-xs text-status-warning-text">{t('reports.embeds.configurator.parameters.required', 'Required')}</span>
          ) : null}
        </div>
        <SegmentedControl
          value={draft.source}
          onValueChange={(value) => {
            if (value === 'record-field') onChange({ source: 'record-field', recordField: '' })
            else if (value === 'literal') onChange({ source: 'literal', value: undefined })
            else onChange({ source: 'none' })
          }}
          aria-label={t('reports.embeds.configurator.parameters.source', 'Value source')}
        >
          <SegmentedControlItem value="record-field">{t('reports.embeds.configurator.parameters.fromRecord', 'From this record')}</SegmentedControlItem>
          <SegmentedControlItem value="literal">{t('reports.embeds.configurator.parameters.fixed', 'Fixed value')}</SegmentedControlItem>
          <SegmentedControlItem value="none">{t('reports.embeds.configurator.parameters.unbound', 'Not set')}</SegmentedControlItem>
        </SegmentedControl>
      </div>
      {draft.source === 'record-field' ? (
        <FieldPicker
          value={draft.recordField}
          fieldOptions={host.fields}
          allowsCustomFields={host.allowsCustomFields}
          onChange={(recordField) => onChange({ source: 'record-field', recordField })}
          ariaLabel={t('reports.embeds.configurator.parameters.recordField', 'Record field')}
        />
      ) : draft.source === 'literal' ? (
        <ParameterValueInput param={param} value={draft.value} onChange={(value) => onChange({ source: 'literal', value })} />
      ) : null}
      {issues.map((issue) => (
        <p key={`${issue.code}-${issue.path}`} className="text-xs text-status-error-text">{issueMessage(issue)}</p>
      ))}
    </li>
  )
}

function ConditionEditor({
  value,
  onChange,
  fieldOptions,
  allowsCustomFields,
}: {
  value: ConditionDraft
  onChange: (next: ConditionDraft) => void
  fieldOptions: EmbedHostSpot['fields']
  allowsCustomFields: boolean
}) {
  const t = useT()
  const updateRow = (index: number, patch: Partial<ConditionDraft['rows'][number]>) => {
    onChange({ ...value, rows: value.rows.map((row, rowIndex) => (rowIndex === index ? { ...row, ...patch } : row)) })
  }
  return (
    <div className="space-y-2" data-testid="reports-embed-condition">
      <div className="flex items-center justify-between gap-2">
        <span className="text-sm text-foreground">{t('reports.embed.configurator.condition', 'Show only for records where')}</span>
        {value.rows.length > 1 ? (
          <SegmentedControl value={value.match} onValueChange={(next) => onChange({ ...value, match: next as 'and' | 'or' })} aria-label={t('reports.embed.configurator.match', 'Match')}>
            <SegmentedControlItem value="and">{t('reports.embed.configurator.matchAll', 'All')}</SegmentedControlItem>
            <SegmentedControlItem value="or">{t('reports.embed.configurator.matchAny', 'Any')}</SegmentedControlItem>
          </SegmentedControl>
        ) : null}
      </div>
      {value.rows.map((row, index) => (
        <div key={index} className="grid grid-cols-1 gap-2 rounded-md border border-border/60 p-2 sm:grid-cols-2">
          <FieldPicker
            value={row.field}
            fieldOptions={fieldOptions}
            allowsCustomFields={allowsCustomFields}
            onChange={(field) => updateRow(index, { field })}
            ariaLabel={t('reports.embed.configurator.conditionField', 'Field')}
          />
          <Select value={row.op} onValueChange={(op) => updateRow(index, { op: op as EmbedConditionOp })}>
            <SelectTrigger aria-label={t('reports.embed.configurator.conditionOp', 'Operator')}><SelectValue /></SelectTrigger>
            <SelectContent>
              {EMBED_CONDITION_OPS.map((op) => (
                <SelectItem key={op} value={op}>{t(`reports.embed.conditionOp.${op}`, op)}</SelectItem>
              ))}
            </SelectContent>
          </Select>
          {conditionOpTakesValue(row.op) ? (
            <Input
              value={row.value}
              onChange={(event) => updateRow(index, { value: event.target.value })}
              placeholder={row.op === 'in' || row.op === 'nin' ? t('reports.embed.configurator.listValue', 'a, b, c') : ''}
              aria-label={t('reports.embed.configurator.conditionValue', 'Value')}
            />
          ) : <span />}
          <IconButton
            type="button"
            variant="ghost"
            size="sm"
            aria-label={t('reports.embed.configurator.removeRule', 'Remove rule')}
            onClick={() => onChange({ ...value, rows: value.rows.filter((_, rowIndex) => rowIndex !== index) })}
          >
            <Trash2 className="size-4" aria-hidden />
          </IconButton>
        </div>
      ))}
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={() => onChange({ ...value, rows: [...value.rows, { field: '', op: 'eq', value: '' }] })}
      >
        <Plus className="size-4" aria-hidden />
        <span>{t('reports.embed.configurator.addRule', 'Add rule')}</span>
      </Button>
    </div>
  )
}

export default EmbedConfiguratorDialog
