'use client'

import { useInvalidatePipelineMetadata } from '../../../../components/pipelineQueries'
import * as React from 'react'
import { ChevronDown, ChevronUp } from 'lucide-react'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { hasAllFeatures } from '@open-mercato/shared/security/features'
import { useBackendChrome } from '@open-mercato/ui/backend/BackendChromeProvider'
import { apiCall, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { Button } from '@open-mercato/ui/primitives/button'
import { Checkbox } from '@open-mercato/ui/primitives/checkbox'
import { IconButton } from '@open-mercato/ui/primitives/icon-button'
import { Input } from '@open-mercato/ui/primitives/input'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@open-mercato/ui/primitives/dialog'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@open-mercato/ui/primitives/select'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { AppearanceSelector, type AppearanceSelectorLabels } from '@open-mercato/core/modules/dictionaries/components/AppearanceSelector'
import { renderDictionaryColor, renderDictionaryIcon, ICON_SUGGESTIONS } from '@open-mercato/core/modules/dictionaries/components/dictionaryAppearance'
import { metadata as pipelineMetadata } from '../../../customers/deals/pipeline/page.meta'

type Pipeline = {
  id: string
  name: string
  isDefault: boolean
  stageProbabilitiesEnabled?: boolean
  updatedAt?: string | null
}

type PipelineStage = {
  id: string
  pipelineId: string
  label: string
  order: number
  defaultProbability?: number | null
  color: string | null
  icon: string | null
  updatedAt?: string | null
}

type PipelineDialogState =
  | { mode: 'create' }
  | { mode: 'edit'; pipeline: Pipeline }
  | null

type StageDialogState =
  | { mode: 'create' }
  | { mode: 'edit'; stage: PipelineStage }
  | null

function parseStageProbabilityInput(value: string): number | null {
  const trimmed = value.trim()
  if (!trimmed.length) return null
  const parsed = Math.round(Number(trimmed))
  if (!Number.isFinite(parsed)) return null
  return Math.min(100, Math.max(0, parsed))
}

function submitOnEnter(event: React.KeyboardEvent, save: () => Promise<void>) {
  if (event.key !== 'Enter' || event.nativeEvent.isComposing) return
  event.preventDefault()
  event.stopPropagation()
  if (!event.repeat) void save()
}

function submitOnDialogShortcut(save: () => Promise<void>): React.KeyboardEventHandler {
  return (event) => {
    if (!(event.ctrlKey || event.metaKey)) return
    if (!(event.target instanceof Node) || !event.currentTarget.contains(event.target)) return
    submitOnEnter(event, save)
  }
}

export default function PipelineStagesPage() {
  const t = useT()
  const { payload } = useBackendChrome()
  const canViewPipeline = hasAllFeatures(payload?.grantedFeatures, pipelineMetadata.requireFeatures)
  const { confirm, ConfirmDialogElement } = useConfirmDialog()

  const [pipelines, setPipelines] = React.useState<Pipeline[]>([])
  const [selectedPipelineId, setSelectedPipelineId] = React.useState<string | null>(null)
  const [stages, setStages] = React.useState<PipelineStage[]>([])
  const [loadingPipelines, setLoadingPipelines] = React.useState(true)
  const [loadingStages, setLoadingStages] = React.useState(false)
  const [pipelineDialog, setPipelineDialog] = React.useState<PipelineDialogState>(null)
  const [stageDialog, setStageDialog] = React.useState<StageDialogState>(null)
  const [pipelineName, setPipelineName] = React.useState('')
  const [pipelineIsDefault, setPipelineIsDefault] = React.useState(false)
  const [pipelineStageProbabilitiesEnabled, setPipelineStageProbabilitiesEnabled] = React.useState(false)
  const [stageName, setStageName] = React.useState('')
  const [stageColor, setStageColor] = React.useState<string | null>(null)
  const [stageIcon, setStageIcon] = React.useState<string | null>(null)
  const [stageDefaultProbability, setStageDefaultProbability] = React.useState('')
  const [saving, setSaving] = React.useState(false)

  const invalidateMetadata = useInvalidatePipelineMetadata()
  const { runMutation, retryLastMutation } = useGuardedMutation<{
    formId: string
    resourceKind: string
    retryLastMutation: () => Promise<boolean>
  }>({
    contextId: 'customers-pipeline-stages-page',
    blockedMessage: t('ui.forms.flash.saveBlocked', 'Save blocked by validation'),
  })
  const pipelineMutationContext = React.useMemo(
    () => ({
      formId: 'customers-pipeline-stages-page',
      resourceKind: 'customers.pipeline',
      retryLastMutation,
    }),
    [retryLastMutation],
  )
  const stageMutationContext = React.useMemo(
    () => ({
      formId: 'customers-pipeline-stages-page',
      resourceKind: 'customers.pipeline_stage',
      retryLastMutation,
    }),
    [retryLastMutation],
  )

  const selectedPipeline = React.useMemo(
    () => pipelines.find((p) => p.id === selectedPipelineId) ?? null,
    [pipelines, selectedPipelineId],
  )
  const stageProbabilitiesEnabled = selectedPipeline?.stageProbabilitiesEnabled === true

  const loadPipelines = React.useCallback(async () => {
    setLoadingPipelines(true)
    try {
      const result = await apiCall<{ items: Pipeline[] }>('/api/customers/pipelines')
      if (result.ok && result.result?.items) {
        const items = result.result.items
        setPipelines(items)
        if (!selectedPipelineId && items.length > 0) {
          const defaultPipeline = items.find((p) => p.isDefault) ?? items[0]
          setSelectedPipelineId(defaultPipeline.id)
        }
      }
    } catch {
      flash(t('customers.config.pipelineStages.errorLoadPipelines', 'Failed to load pipelines'), 'error')
    } finally {
      setLoadingPipelines(false)
    }
  }, [selectedPipelineId, t])

  const loadStages = React.useCallback(async (pipelineId: string) => {
    setLoadingStages(true)
    try {
      const result = await apiCall<{ items: PipelineStage[] }>(
        `/api/customers/pipeline-stages?pipelineId=${encodeURIComponent(pipelineId)}`
      )
      if (result.ok && result.result?.items) {
        setStages(result.result.items)
      }
    } catch {
      flash(t('customers.config.pipelineStages.errorLoadStages', 'Failed to load pipeline stages'), 'error')
    } finally {
      setLoadingStages(false)
    }
  }, [t])

  React.useEffect(() => {
    void loadPipelines()
  }, [loadPipelines])

  React.useEffect(() => {
    if (selectedPipelineId) {
      void loadStages(selectedPipelineId)
    } else {
      setStages([])
    }
  }, [selectedPipelineId, loadStages])

  function openCreatePipeline() {
    setPipelineName('')
    setPipelineIsDefault(false)
    setPipelineStageProbabilitiesEnabled(false)
    setPipelineDialog({ mode: 'create' })
  }

  function openEditPipeline(pipeline: Pipeline) {
    setPipelineName(pipeline.name)
    setPipelineIsDefault(pipeline.isDefault)
    setPipelineStageProbabilitiesEnabled(pipeline.stageProbabilitiesEnabled === true)
    setPipelineDialog({ mode: 'edit', pipeline })
  }

  async function savePipeline() {
    if (saving || !pipelineName.trim()) return
    setSaving(true)
    const pipelinePayload = {
      name: pipelineName.trim(),
      isDefault: pipelineIsDefault,
      stageProbabilitiesEnabled: pipelineStageProbabilitiesEnabled,
    }
    try {
      if (pipelineDialog?.mode === 'create') {
        let newId: string | null = null
        try {
          await runMutation({
            operation: async () => {
              const result = await apiCall<{ id: string }>('/api/customers/pipelines', {
                method: 'POST',
                body: JSON.stringify(pipelinePayload),
                headers: { 'Content-Type': 'application/json' },
              })
              if (!result.ok) {
                throw new Error(t('customers.config.pipelineStages.errorCreatePipeline', 'Failed to create pipeline'))
              }
              newId = result.result?.id ?? null
            },
            context: pipelineMutationContext,
            mutationPayload: { action: 'create', ...pipelinePayload },
          })
        } catch (err) {
          const msg = err instanceof Error && err.message ? err.message : t('customers.config.pipelineStages.errorCreatePipeline', 'Failed to create pipeline')
          flash(msg, 'error')
          return
        }
        flash(t('customers.config.pipelineStages.createdPipeline', 'Pipeline created'), 'success')
        invalidateMetadata('pipelines')
        await loadPipelines()
        if (newId) setSelectedPipelineId(newId)
      } else if (pipelineDialog?.mode === 'edit') {
        const targetPipeline = pipelineDialog.pipeline
        try {
          await runMutation({
            operation: async () => {
              const result = await withScopedApiRequestHeaders(
                buildOptimisticLockHeader(targetPipeline.updatedAt),
                () => apiCall('/api/customers/pipelines', {
                  method: 'PUT',
                  body: JSON.stringify({ id: targetPipeline.id, ...pipelinePayload }),
                  headers: { 'Content-Type': 'application/json' },
                }),
              )
              if (!result.ok) {
                throw new Error(t('customers.config.pipelineStages.errorUpdatePipeline', 'Failed to update pipeline'))
              }
            },
            context: pipelineMutationContext,
            mutationPayload: { action: 'update', id: targetPipeline.id, ...pipelinePayload },
          })
        } catch (err) {
          const msg = err instanceof Error && err.message ? err.message : t('customers.config.pipelineStages.errorUpdatePipeline', 'Failed to update pipeline')
          flash(msg, 'error')
          return
        }
        flash(t('customers.config.pipelineStages.updatedPipeline', 'Pipeline updated'), 'success')
        invalidateMetadata('pipelines')
        await loadPipelines()
      }
      setPipelineDialog(null)
    } finally {
      setSaving(false)
    }
  }

  async function deletePipeline(pipeline: Pipeline) {
    const confirmed = await confirm({
      title: t('customers.config.pipelineStages.deletePipelineTitle', 'Delete pipeline?'),
      text: t(
        'customers.config.pipelineStages.deletePipelineDesc',
        'This pipeline and all its stages will be permanently removed. Deals assigned to it will lose their pipeline assignment.',
      ),
      confirmText: t('customers.config.pipelineStages.deletePipelineConfirm', 'Delete'),
      variant: 'destructive',
    })
    if (!confirmed) return
    try {
      await runMutation({
        operation: async () => {
          const result = await withScopedApiRequestHeaders(
            buildOptimisticLockHeader(pipeline.updatedAt),
            () => apiCall('/api/customers/pipelines', {
              method: 'DELETE',
              body: JSON.stringify({ id: pipeline.id }),
              headers: { 'Content-Type': 'application/json' },
            }),
          )
          if (!result.ok) {
            const error = (result.result as { error?: string })?.error
            throw new Error(error ?? t('customers.config.pipelineStages.errorDeletePipeline', 'Failed to delete pipeline'))
          }
        },
        context: pipelineMutationContext,
        mutationPayload: { action: 'delete', id: pipeline.id },
      })
    } catch (err) {
      const msg = err instanceof Error && err.message ? err.message : t('customers.config.pipelineStages.errorDeletePipeline', 'Failed to delete pipeline')
      flash(msg, 'error')
      return
    }
    flash(t('customers.config.pipelineStages.deletedPipeline', 'Pipeline deleted'), 'success')
    if (selectedPipelineId === pipeline.id) setSelectedPipelineId(null)
    invalidateMetadata('pipelines')
    await loadPipelines()
  }

  function openCreateStage() {
    setStageName('')
    setStageColor(null)
    setStageIcon(null)
    setStageDefaultProbability('')
    setStageDialog({ mode: 'create' })
  }

  function openEditStage(stage: PipelineStage) {
    setStageName(stage.label)
    setStageColor(stage.color)
    setStageIcon(stage.icon)
    setStageDefaultProbability(typeof stage.defaultProbability === 'number' ? String(stage.defaultProbability) : '')
    setStageDialog({ mode: 'edit', stage })
  }

  async function saveStage() {
    if (saving || !stageName.trim() || !selectedPipelineId) return
    setSaving(true)
    const probabilityPayload = stageProbabilitiesEnabled
      ? { defaultProbability: parseStageProbabilityInput(stageDefaultProbability) }
      : {}
    try {
      if (stageDialog?.mode === 'create') {
        const appearancePayload = {
          ...(stageColor !== null ? { color: stageColor } : {}),
          ...(stageIcon !== null ? { icon: stageIcon } : {}),
          ...probabilityPayload,
        }
        try {
          await runMutation({
            operation: async () => {
              const result = await apiCall('/api/customers/pipeline-stages', {
                method: 'POST',
                body: JSON.stringify({ pipelineId: selectedPipelineId, label: stageName.trim(), ...appearancePayload }),
                headers: { 'Content-Type': 'application/json' },
              })
              if (!result.ok) {
                throw new Error(t('customers.config.pipelineStages.errorCreateStage', 'Failed to create stage'))
              }
            },
            context: stageMutationContext,
            mutationPayload: { action: 'create', pipelineId: selectedPipelineId, label: stageName.trim(), ...appearancePayload },
          })
        } catch (err) {
          const msg = err instanceof Error && err.message ? err.message : t('customers.config.pipelineStages.errorCreateStage', 'Failed to create stage')
          flash(msg, 'error')
          return
        }
        flash(t('customers.config.pipelineStages.createdStage', 'Stage created'), 'success')
      } else if (stageDialog?.mode === 'edit') {
        const targetStage = stageDialog.stage
        try {
          await runMutation({
            operation: async () => {
              const result = await withScopedApiRequestHeaders(
                buildOptimisticLockHeader(targetStage.updatedAt),
                () => apiCall('/api/customers/pipeline-stages', {
                  method: 'PUT',
                  body: JSON.stringify({ id: targetStage.id, label: stageName.trim(), color: stageColor, icon: stageIcon, ...probabilityPayload }),
                  headers: { 'Content-Type': 'application/json' },
                }),
              )
              if (!result.ok) {
                throw new Error(t('customers.config.pipelineStages.errorUpdateStage', 'Failed to update stage'))
              }
            },
            context: stageMutationContext,
            mutationPayload: { action: 'update', id: targetStage.id, label: stageName.trim(), color: stageColor, icon: stageIcon, ...probabilityPayload },
          })
        } catch (err) {
          const msg = err instanceof Error && err.message ? err.message : t('customers.config.pipelineStages.errorUpdateStage', 'Failed to update stage')
          flash(msg, 'error')
          return
        }
        flash(t('customers.config.pipelineStages.updatedStage', 'Stage updated'), 'success')
      }
      setStageDialog(null)
      invalidateMetadata('stages')
      await loadStages(selectedPipelineId)
    } finally {
      setSaving(false)
    }
  }

  async function deleteStage(stage: PipelineStage) {
    const confirmed = await confirm({
      title: t('customers.config.pipelineStages.deleteStagTitle', 'Delete stage?'),
      text: t(
        'customers.config.pipelineStages.deleteStageDesc',
        'This stage will be permanently removed. Deals assigned to it will lose their stage assignment.',
      ),
      confirmText: t('customers.config.pipelineStages.deleteStageConfirm', 'Delete'),
      variant: 'destructive',
    })
    if (!confirmed) return
    try {
      await runMutation({
        operation: async () => {
          const result = await withScopedApiRequestHeaders(
            buildOptimisticLockHeader(stage.updatedAt),
            () => apiCall('/api/customers/pipeline-stages', {
              method: 'DELETE',
              body: JSON.stringify({ id: stage.id }),
              headers: { 'Content-Type': 'application/json' },
            }),
          )
          if (!result.ok) {
            const error = (result.result as { error?: string })?.error
            throw new Error(error ?? t('customers.config.pipelineStages.errorDeleteStage', 'Failed to delete stage'))
          }
        },
        context: stageMutationContext,
        mutationPayload: { action: 'delete', id: stage.id },
      })
    } catch (err) {
      const msg = err instanceof Error && err.message ? err.message : t('customers.config.pipelineStages.errorDeleteStage', 'Failed to delete stage')
      flash(msg, 'error')
      return
    }
    flash(t('customers.config.pipelineStages.deletedStage', 'Stage deleted'), 'success')
    invalidateMetadata('stages')
    if (selectedPipelineId) await loadStages(selectedPipelineId)
  }

  async function moveStage(index: number, direction: 'up' | 'down') {
    const nextIndex = direction === 'up' ? index - 1 : index + 1
    if (nextIndex < 0 || nextIndex >= stages.length) return

    const reordered = [...stages]
    const [moved] = reordered.splice(index, 1)
    reordered.splice(nextIndex, 0, moved)

    const updated = reordered.map((stage, i) => ({ ...stage, order: i }))
    setStages(updated)

    const orderedStages = updated.map((s) => ({ id: s.id, order: s.order }))
    try {
      await runMutation({
        operation: async () => {
          const result = await apiCall('/api/customers/pipeline-stages/reorder', {
            method: 'POST',
            body: JSON.stringify({ stages: orderedStages }),
            headers: { 'Content-Type': 'application/json' },
          })
          if (!result.ok) {
            throw new Error(t('customers.config.pipelineStages.errorReorder', 'Failed to reorder stages'))
          }
        },
        context: stageMutationContext,
        mutationPayload: { action: 'reorder', stages: orderedStages },
      })
      invalidateMetadata('stages')
    } catch (err) {
      const msg = err instanceof Error && err.message ? err.message : t('customers.config.pipelineStages.errorReorder', 'Failed to reorder stages')
      flash(msg, 'error')
      if (selectedPipelineId) await loadStages(selectedPipelineId)
    }
  }

  const appearanceLabels = React.useMemo<AppearanceSelectorLabels>(() => ({
    colorLabel: t('customers.config.pipelineStages.colorLabel', 'Color'),
    colorHelp: t('customers.config.pipelineStages.colorHelp', 'Pick a highlight color for this entry.'),
    colorClearLabel: t('customers.config.pipelineStages.colorClear', 'Remove color'),
    iconLabel: t('customers.config.pipelineStages.iconLabel', 'Icon'),
    iconPlaceholder: t('customers.config.pipelineStages.iconPlaceholder', 'Type an emoji or pick one of the suggestions.'),
    iconPickerTriggerLabel: t('customers.config.pipelineStages.iconBrowse', 'Browse icons and emojis'),
    iconSearchPlaceholder: t('customers.config.pipelineStages.iconSearchPlaceholder', 'Search icons or emojis…'),
    iconSearchEmptyLabel: t('customers.config.pipelineStages.iconSearchEmpty', 'No icons match your search.'),
    iconSuggestionsLabel: t('customers.config.pipelineStages.iconSuggestions', 'Suggestions'),
    iconClearLabel: t('customers.config.pipelineStages.iconClear', 'Remove icon'),
    previewEmptyLabel: t('customers.config.pipelineStages.previewEmpty', 'None'),
  }), [t])

  return (
    <Page>
      <PageBody>
        <div className="space-y-6 max-w-2xl">
          <div className="flex items-center justify-between">
            <h2 className="text-lg font-semibold">
              {t('customers.config.pipelineStages.title', 'Pipeline stages')}
            </h2>
            {canViewPipeline ? <a
              href="/backend/customers/deals/pipeline"
              className="text-sm text-muted-foreground hover:underline"
            >
              {t('customers.config.pipelineStages.viewBoard', 'View pipeline board')} →
            </a> : null}
          </div>

          {loadingPipelines ? (
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <Spinner size="sm" />
              {t('customers.config.pipelineStages.loadingPipelines', 'Loading pipelines…')}
            </div>
          ) : (
            <>
              <div className="flex items-center gap-3">
                <Select
                  value={selectedPipelineId || undefined}
                  onValueChange={(value) => setSelectedPipelineId(value || null)}
                  disabled={pipelines.length === 0}
                >
                  <SelectTrigger className="w-full max-w-xs">
                    <SelectValue
                      placeholder={
                        pipelines.length === 0
                          ? t('customers.config.pipelineStages.noPipelines', 'No pipelines yet')
                          : undefined
                      }
                    />
                  </SelectTrigger>
                  <SelectContent>
                    {pipelines.map((p) => (
                      <SelectItem key={p.id} value={p.id}>
                        {p.name}{p.isDefault ? ` (${t('customers.config.pipelineStages.default', 'default')})` : ''}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {selectedPipeline && (
                  <>
                    <Button variant="outline" size="sm" onClick={() => openEditPipeline(selectedPipeline)}>
                      {t('customers.config.pipelineStages.editPipeline', 'Edit')}
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      className="text-destructive"
                      onClick={() => deletePipeline(selectedPipeline)}
                    >
                      {t('customers.config.pipelineStages.deletePipeline', 'Delete')}
                    </Button>
                  </>
                )}
                <Button variant="outline" size="sm" onClick={openCreatePipeline}>
                  {t('customers.config.pipelineStages.addPipeline', '+ Add pipeline')}
                </Button>
              </div>

              {selectedPipelineId && (
                <div className="space-y-3">
                  <div className="flex items-center justify-between">
                    <h3 className="text-sm font-medium text-muted-foreground">
                      {t('customers.config.pipelineStages.stagesTitle', 'Stages')}
                    </h3>
                    <Button size="sm" onClick={openCreateStage}>
                      {t('customers.config.pipelineStages.addStage', '+ Add stage')}
                    </Button>
                  </div>

                  {loadingStages ? (
                    <div className="flex items-center gap-2 text-sm text-muted-foreground">
                      <Spinner size="sm" />
                      {t('customers.config.pipelineStages.loadingStages', 'Loading stages…')}
                    </div>
                  ) : stages.length === 0 ? (
                    <p className="text-sm text-muted-foreground">
                      {t('customers.config.pipelineStages.noStages', 'No stages yet. Add your first stage.')}
                    </p>
                  ) : (
                    <div className="divide-y rounded-md border">
                      {stages.map((stage, index) => (
                        <div key={stage.id} className="flex items-center gap-3 px-4 py-3">
                          <div className="flex flex-col gap-1">
                            <IconButton
                              type="button"
                              variant="ghost"
                              size="xs"
                              className="text-muted-foreground hover:text-foreground"
                              onClick={() => moveStage(index, 'up')}
                              disabled={index === 0}
                              aria-label={t('customers.config.pipelineStages.moveUp', 'Move up')}
                            >
                              <ChevronUp className="size-4" />
                            </IconButton>
                            <IconButton
                              type="button"
                              variant="ghost"
                              size="xs"
                              className="text-muted-foreground hover:text-foreground"
                              onClick={() => moveStage(index, 'down')}
                              disabled={index === stages.length - 1}
                              aria-label={t('customers.config.pipelineStages.moveDown', 'Move down')}
                            >
                              <ChevronDown className="size-4" />
                            </IconButton>
                          </div>
                          <span className="flex-1 text-sm flex items-center gap-2">
                            {stage.color ? renderDictionaryColor(stage.color) : null}
                            {stage.icon ? renderDictionaryIcon(stage.icon) : null}
                            {stage.label}
                            {stageProbabilitiesEnabled && typeof stage.defaultProbability === 'number' ? (
                              <span className="rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground">
                                {stage.defaultProbability}%
                              </span>
                            ) : null}
                          </span>
                          <Button variant="ghost" size="sm" onClick={() => openEditStage(stage)}>
                            {t('customers.config.pipelineStages.editStage', 'Edit')}
                          </Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            className="text-destructive"
                            onClick={() => deleteStage(stage)}
                          >
                            {t('customers.config.pipelineStages.deleteStage', 'Delete')}
                          </Button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </div>

        <Dialog open={pipelineDialog !== null} onOpenChange={(open) => { if (!open) setPipelineDialog(null) }}>
          <DialogContent onKeyDownCapture={submitOnDialogShortcut(savePipeline)}>
            <DialogHeader>
              <DialogTitle>
                {pipelineDialog?.mode === 'create'
                  ? t('customers.config.pipelineStages.createPipelineTitle', 'Create pipeline')
                  : t('customers.config.pipelineStages.editPipelineTitle', 'Edit pipeline')}
              </DialogTitle>
            </DialogHeader>
            <div className="space-y-4 py-2">
              <div className="space-y-1">
                <label className="text-sm font-medium">
                  {t('customers.config.pipelineStages.pipelineName', 'Name')}
                </label>
                <Input
                  value={pipelineName}
                  onChange={(e) => setPipelineName(e.target.value)}
                  placeholder={t('customers.config.pipelineStages.pipelineNamePlaceholder', 'e.g. Sales Pipeline')}
                  onKeyDown={(event) => submitOnEnter(event, savePipeline)}
                  autoFocus
                />
              </div>
              <label htmlFor="pipeline-is-default" className="flex items-center gap-2 text-sm cursor-pointer">
                <Checkbox
                  id="pipeline-is-default"
                  checked={pipelineIsDefault}
                  onCheckedChange={(checked) => setPipelineIsDefault(checked === true)}
                />
                {t('customers.config.pipelineStages.setAsDefault', 'Set as default pipeline')}
              </label>
              <div className="flex items-start gap-2">
                <Checkbox
                  id="pipeline-stage-probabilities"
                  checked={pipelineStageProbabilitiesEnabled}
                  onCheckedChange={(checked) => setPipelineStageProbabilitiesEnabled(checked === true)}
                />
                <div className="space-y-1">
                  <label htmlFor="pipeline-stage-probabilities" className="text-sm cursor-pointer">
                    {t('customers.pipelines.form.stageProbabilitiesEnabled', 'Use default stage probabilities')}
                  </label>
                  <p className="text-xs text-muted-foreground">
                    {t('customers.pipelines.form.stageProbabilitiesHelp', "Automatically set a deal's probability when it moves to a stage.")}
                  </p>
                </div>
              </div>
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={() => setPipelineDialog(null)} disabled={saving}>
                {t('customers.config.pipelineStages.cancel', 'Cancel')}
              </Button>
              <Button onClick={() => void savePipeline()} disabled={saving || !pipelineName.trim()}>
                {saving ? <Spinner size="sm" /> : t('customers.config.pipelineStages.save', 'Save')}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        <Dialog open={stageDialog !== null} onOpenChange={(open) => { if (!open) setStageDialog(null) }}>
          <DialogContent onKeyDownCapture={submitOnDialogShortcut(saveStage)}>
            <DialogHeader>
              <DialogTitle>
                {stageDialog?.mode === 'create'
                  ? t('customers.config.pipelineStages.createStageTitle', 'Create stage')
                  : t('customers.config.pipelineStages.editStageTitle', 'Edit stage')}
              </DialogTitle>
            </DialogHeader>
            <div className="space-y-4 py-2">
              <div className="space-y-1">
                <label className="text-sm font-medium">
                  {t('customers.config.pipelineStages.stageName', 'Stage name')}
                </label>
                <Input
                  value={stageName}
                  onChange={(e) => setStageName(e.target.value)}
                  placeholder={t('customers.config.pipelineStages.stageNamePlaceholder', 'e.g. Qualification')}
                  onKeyDown={(event) => submitOnEnter(event, saveStage)}
                  autoFocus
                />
              </div>
              {stageProbabilitiesEnabled ? (
                <div className="space-y-1">
                  <label htmlFor="stage-default-probability" className="text-sm font-medium">
                    {t('customers.pipelines.stageForm.defaultProbability', 'Default probability (%)')}
                  </label>
                  <Input
                    id="stage-default-probability"
                    type="number"
                    min={0}
                    max={100}
                    step={1}
                    inputMode="numeric"
                    value={stageDefaultProbability}
                    onChange={(event) => setStageDefaultProbability(event.target.value)}
                    placeholder={t('customers.pipelines.stageForm.defaultProbabilityPlaceholder', 'e.g. 40')}
                  />
                  <p className="text-xs text-muted-foreground">
                    {t('customers.pipelines.stageForm.defaultProbabilityHelp', 'Applied to deals entering this stage. Leave empty to keep the deal probability unchanged.')}
                  </p>
                </div>
              ) : null}
              <AppearanceSelector
                color={stageColor}
                icon={stageIcon}
                onColorChange={setStageColor}
                onIconChange={setStageIcon}
                labels={appearanceLabels}
                iconSuggestions={ICON_SUGGESTIONS}
              />
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={() => setStageDialog(null)} disabled={saving}>
                {t('customers.config.pipelineStages.cancel', 'Cancel')}
              </Button>
              <Button onClick={() => void saveStage()} disabled={saving || !stageName.trim()}>
                {saving ? <Spinner size="sm" /> : t('customers.config.pipelineStages.save', 'Save')}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      {ConfirmDialogElement}
      </PageBody>
    </Page>
  )
}
