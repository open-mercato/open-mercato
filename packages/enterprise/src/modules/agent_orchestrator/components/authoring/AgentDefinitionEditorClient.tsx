"use client"

import * as React from 'react'
import Link from 'next/link'
import { Archive, ArrowLeft, Save, Trash2, Upload } from 'lucide-react'
import { Alert, AlertDescription, AlertTitle } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import { EmptyState } from '@open-mercato/ui/primitives/empty-state'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import { Tag } from '@open-mercato/ui/primitives/tag'
import { SimpleTooltip } from '@open-mercato/ui/primitives/tooltip'
import { ErrorMessage, LoadingMessage } from '@open-mercato/ui/backend/detail'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { formatNumber } from '../types'
import { useAgentDefinitionEditor } from './useAgentDefinitionEditor'
import { AgentStageRing, type AuthoringSlotId, type AuthoringSlotMeta } from './AgentStageRing'
import { resolveOrbPalette } from './orbPalettes'
import {
  computeAuthoringTokenBreakdown,
  formatUsdEstimate,
  hasFactPathInForm,
  parseSampleInputObject,
  resolveEffectiveModelItem,
} from './orbTokenEstimate'
import { IdentityInspector } from './inspectors/IdentityInspector'
import { InstructionsInspector } from './inspectors/InstructionsInspector'
import { ToolsInspector } from './inspectors/ToolsInspector'
import { SkillsInspector } from './inspectors/SkillsInspector'
import { AttachmentsInspector } from './inspectors/AttachmentsInspector'
import { ModelInspector } from './inspectors/ModelInspector'
import { OutputAndActionsInspector } from './inspectors/OutputAndActionsInspector'
import { AccessInspector } from './inspectors/AccessInspector'
import { SampleInputInspector } from './inspectors/SampleInputInspector'
import { FactsEditor } from './FactsEditor'
import { AuthoringConfirmDialog } from './AuthoringConfirmDialog'
import { countAvailableSelection, MAX_AUTHORING_SKILLS, MAX_AUTHORING_TOOLS } from './slotCounts'
import { isOutcomeSchemaTextValid, validateOutcomeSchemaClient } from './schemaValidation'

const SLUG_REGEX = /^[a-z][a-z0-9_-]{1,56}$/

type AgentDefinitionEditorClientProps = {
  mode: 'create' | 'edit'
  agentId?: string
}

export function AgentDefinitionEditorClient({ mode, agentId }: AgentDefinitionEditorClientProps) {
  const t = useT()
  const locale = useLocale()
  const fmtInt = React.useCallback((n: number) => formatNumber(n, locale) ?? String(n), [locale])
  const [selectedSlot, setSelectedSlot] = React.useState<AuthoringSlotId>('identity')
  const stageRef = React.useRef<HTMLDivElement | null>(null)
  const inspectorRef = React.useRef<HTMLDivElement | null>(null)

  const editor = useAgentDefinitionEditor(mode, agentId)

  const handleSelectSlot = React.useCallback((slotId: AuthoringSlotId) => {
    setSelectedSlot(slotId)
    if (typeof window !== 'undefined' && window.innerWidth <= 1280) {
      window.setTimeout(() => {
        inspectorRef.current?.scrollIntoView({ block: 'start', behavior: 'smooth' })
      }, 40)
    }
  }, [])

  const { form, catalog, inheritedTools } = editor
  const effectiveMode = editor.effectiveMode
  const effectiveAgentId = editor.effectiveAgentId ?? (form.slug.trim() ? `custom.${form.slug.trim()}` : '')

  const tokens = React.useMemo(
    () => computeAuthoringTokenBreakdown(form, catalog, inheritedTools),
    [form, catalog, inheritedTools],
  )

  const resolvedModel = React.useMemo(
    () => resolveEffectiveModelItem(form, catalog),
    [form, catalog],
  )

  const orbPalette = React.useMemo(
    () =>
      resolveOrbPalette({
        providerId: resolvedModel.providerId,
        modelId: resolvedModel.modelId,
        tags: resolvedModel.item?.tags,
      }),
    [resolvedModel],
  )

  const sampleParsed = React.useMemo(
    () => parseSampleInputObject(form.sampleInputText),
    [form.sampleInputText],
  )

  const attachmentMismatch = React.useMemo(() => {
    const modalities = resolvedModel.item?.inputModalities
    if (!modalities || modalities.length === 0) return []
    const miss: string[] = []
    if (form.acceptedMediaTypes.includes('image') && !modalities.includes('image')) miss.push('image')
    if (form.acceptedMediaTypes.includes('pdf') && !modalities.includes('pdf')) miss.push('pdf')
    return miss
  }, [form.acceptedMediaTypes, resolvedModel.item])

  const outcomeErrors = React.useMemo(
    () => validateOutcomeSchemaClient(form.outcomeSchema, form.resultKind, form.allowedActions),
    [form.outcomeSchema, form.resultKind, form.allowedActions],
  )

  const outcomeTextValid = React.useMemo(
    () => isOutcomeSchemaTextValid(form.outcomeSchemaText),
    [form.outcomeSchemaText],
  )

  if (editor.loading) {
    return <LoadingMessage label={t('agent_orchestrator.authoring.loading', 'Loading agent editor…')} />
  }
  if (editor.notFound) {
    return <ErrorMessage label={t('agent_orchestrator.authoring.notFound', 'Agent definition not found')} />
  }
  if (editor.loadError) {
    return <ErrorMessage label={t('agent_orchestrator.agentDetail.error', 'Failed to load the agent definition.')} />
  }
  if (editor.orgScopeRequired) {
    return (
      <EmptyState
        title={t('agent_orchestrator.authoring.selectOrganizationTitle', 'Select an organization')}
        description={t(
          'agent_orchestrator.authoring.selectOrganizationRequired',
          'UI-defined agents belong to a single organization. Choose an organization in the top bar switcher to create or edit an agent.',
        )}
        actions={
          <Button asChild variant="outline" size="sm">
            <Link href="/backend/agents">{t('agent_orchestrator.authoring.backToAgents', 'Back to Agents')}</Link>
          </Button>
        }
      />
    )
  }

  const viaCount = Array.from(inheritedTools).filter((id) => !form.tools.includes(id)).length
  const totalTools = form.tools.length + viaCount
  const toolsSlotCount = countAvailableSelection(
    [...form.tools, ...inheritedTools],
    catalog.tools,
    MAX_AUTHORING_TOOLS,
  )
  const skillsSlotCount = countAvailableSelection(form.skills, catalog.skills, MAX_AUTHORING_SKILLS)
  const requiredFeaturesCount = Math.max(
    1,
    new Set(
      ['agent_orchestrator.agents.run', ...form.requiredFeaturesText.split(',').map((s) => s.trim()).filter(Boolean)],
    ).size,
  )

  const parsedTemp = Number(form.temperature)
  const sliderTemp = form.temperature.trim() !== '' && Number.isFinite(parsedTemp)
    ? Math.min(2, Math.max(0, parsedTemp))
    : 0.2
  const parsedSteps = Number(form.maxSteps)
  const sliderSteps = form.maxSteps.trim() !== '' && Number.isFinite(parsedSteps)
    ? Math.min(25, Math.max(1, Math.round(parsedSteps)))
    : 8

  const labelMissing = !form.label.trim()
  const slugTrimmed = form.slug.trim()
  const slugMissing = effectiveMode === 'create' && !slugTrimmed
  const slugInvalid = effectiveMode === 'create' && Boolean(slugTrimmed) && !SLUG_REGEX.test(slugTrimmed)
  const identityOk = !labelMissing && !slugMissing && !slugInvalid
  const identityMissingParts: string[] = []
  if (labelMissing) identityMissingParts.push(t('agent_orchestrator.authoring.fields.label', 'Label').toLowerCase())
  if (slugMissing) identityMissingParts.push(t('agent_orchestrator.authoring.fields.slugShort', 'slug'))
  const identitySub = slugInvalid
    ? t('agent_orchestrator.authoring.identity.invalidSlugShort', 'Invalid format')
    : identityMissingParts.length > 0
      ? t('agent_orchestrator.authoring.identity.missingFields', 'Missing: {fields}', {
          fields: identityMissingParts.join(', '),
        })
      : form.resultKind === 'proposal'
        ? t('agent_orchestrator.authoring.identity.resultKind.proposalTitle', 'Proposal')
        : t('agent_orchestrator.authoring.identity.resultKind.researchTitle', 'Research')

  const instructionsOk = Boolean(form.instructions.trim()) && form.instructions.length <= 32_768
  const actionsScopeNeedsSelection =
    form.resultKind === 'proposal' && form.actionScopeMode === 'selected' && form.allowedActions.length === 0
  const outcomeOk =
    editor.visualFieldsValid && outcomeTextValid && outcomeErrors.length === 0 && !actionsScopeNeedsSelection
  const sampleOk = sampleParsed.state !== 'invalid'

  const leftSlots: AuthoringSlotMeta[] = [
    {
      id: 'identity',
      name: t('agent_orchestrator.authoring.slots.identity', 'Identity'),
      value: t(`agent_orchestrator.agents.list.agentType.${form.agentType}`, form.agentType),
      sub: identitySub,
      configured: identityOk,
      error: !identityOk,
    },
    {
      id: 'instructions',
      name: t('agent_orchestrator.authoring.slots.instructions', 'Instructions'),
      value: form.instructions.trim()
        ? t('agent_orchestrator.authoring.tokensCount', '{count} tokens', {
            count: fmtInt(tokens.instructionsTokens),
          })
        : t('agent_orchestrator.authoring.slots.empty', 'Empty'),
      sub: !form.instructions.trim()
        ? t('agent_orchestrator.authoring.slots.required', 'Required')
        : form.instructions.length > 32_768
          ? t('agent_orchestrator.authoring.slots.instructionsTooLong', 'Too long (max 32,768 chars)')
          : tokens.instructionsCostPerRunUsd !== null
            ? t('agent_orchestrator.authoring.slots.costPerRun', '{cost} / run', {
                cost: formatUsdEstimate(tokens.instructionsCostPerRunUsd, locale),
              })
            : t('agent_orchestrator.authoring.slots.encrypted', 'Encrypted at rest'),
      configured: instructionsOk,
      error: !instructionsOk,
    },
    {
      id: 'tools',
      name: t('agent_orchestrator.authoring.slots.tools', 'Tools'),
      value: t('agent_orchestrator.authoring.slots.toolsCount', '{count} of {available}', toolsSlotCount),
      sub: t('agent_orchestrator.authoring.tokensCount', '{count} tokens', {
        count: fmtInt(tokens.toolsTokens),
      }),
      configured: totalTools > 0,
    },
    {
      id: 'skills',
      name: t('agent_orchestrator.authoring.slots.skills', 'Skills'),
      value: t('agent_orchestrator.authoring.slots.skillsCount', '{count} of {available}', skillsSlotCount),
      sub: form.skills.length > 0
        ? t('agent_orchestrator.authoring.tokensCount', '{count} tokens', {
            count: fmtInt(tokens.skillsTokens),
          })
        : t('agent_orchestrator.authoring.slots.optional', 'Optional'),
      configured: form.skills.length > 0,
    },
    {
      id: 'attachments',
      name: t('agent_orchestrator.authoring.slots.attachments', 'Attachments'),
      value: form.acceptedMediaTypes.length > 0
        ? form.acceptedMediaTypes.join(', ')
        : t('agent_orchestrator.authoring.slots.disabled', 'Disabled'),
      sub: attachmentMismatch.length > 0
        ? t('agent_orchestrator.authoring.slots.modelMissingMedia', 'Model lacks: {media}', {
            media: attachmentMismatch.join(', '),
          })
        : form.acceptedMediaTypes.length > 0
          ? t('agent_orchestrator.authoring.slots.attachmentsActive', 'Enabled via __files')
          : t('agent_orchestrator.authoring.slots.optional', 'Optional'),
      configured: form.acceptedMediaTypes.length > 0 && attachmentMismatch.length === 0,
      warning: attachmentMismatch.length > 0,
    },
  ]

  const rightSlots: AuthoringSlotMeta[] = [
    {
      id: 'model',
      name: t('agent_orchestrator.authoring.slots.model', 'Model'),
      value: !form.defaultProvider
        ? t('agent_orchestrator.authoring.slots.orgDefault', 'Org default')
        : resolvedModel.item?.label ?? form.defaultModel ?? form.defaultProvider,
      sub: form.reasoningEffort
        ? t('agent_orchestrator.authoring.slots.reasoningSummary', 'reasoning: {effort}', {
            effort: form.reasoningEffort,
          })
        : resolvedModel.providerId ?? t('agent_orchestrator.authoring.slots.defaultProviderShort', 'Default'),
      configured: attachmentMismatch.length === 0,
      warning: attachmentMismatch.length > 0,
    },
    {
      id: 'output',
      name: form.resultKind === 'proposal'
        ? t('agent_orchestrator.authoring.slots.outputAndActions', 'Output & Actions')
        : t('agent_orchestrator.authoring.slots.outcome', 'Outcome'),
      value: actionsScopeNeedsSelection
        ? t('agent_orchestrator.authoring.slots.selectActions', 'Select actions')
        : outcomeOk
          ? form.resultKind === 'proposal'
            ? form.actionScopeMode === 'all'
              ? t('agent_orchestrator.authoring.allowedActions.modeAll', 'All workflow actions')
              : t('agent_orchestrator.authoring.slots.actionsCount', '{count} actions', {
                  count: form.allowedActions.length,
                })
            : t('agent_orchestrator.authoring.slots.schemaValid', 'Schema valid')
          : t('agent_orchestrator.authoring.slots.checkSchema', 'Check schema'),
      sub: actionsScopeNeedsSelection
        ? t('agent_orchestrator.authoring.slots.atLeastOneRequired', 'At least 1 required')
        : form.resultKind === 'proposal' && form.actionScopeMode === 'all'
          ? t('agent_orchestrator.authoring.slots.notNarrowed', 'Not narrowed')
          : t('agent_orchestrator.authoring.tokensCount', '{count} tokens', {
              count: fmtInt(tokens.outcomeTokens),
            }),
      configured: outcomeOk,
      error: !outcomeOk,
      warning: outcomeOk && form.resultKind === 'proposal' && form.actionScopeMode === 'all',
    },
    {
      id: 'facts',
      name: t('agent_orchestrator.authoring.slots.facts', 'Caseload facts'),
      value: form.resultKind === 'proposal'
        ? form.facts.length > 0
          ? t('agent_orchestrator.authoring.slots.tilesCount', '{count} tiles', { count: form.facts.length })
          : t('agent_orchestrator.authoring.slots.automatic', 'Automatic')
        : t('agent_orchestrator.authoring.slots.proposalOnly', 'Proposal only'),
      sub: form.resultKind === 'proposal'
        ? form.facts.length > 0
          ? t('agent_orchestrator.authoring.slots.custom', 'Custom')
          : t('agent_orchestrator.authoring.slots.fromOutcome', 'From outcome')
        : t('agent_orchestrator.authoring.slots.notUsed', 'Not used'),
      configured: form.resultKind === 'proposal' && form.facts.length > 0,
      muted: form.resultKind !== 'proposal',
    },
    {
      id: 'access',
      name: t('agent_orchestrator.authoring.slots.access', 'Access'),
      value: t('agent_orchestrator.authoring.slots.permissionsCount', '{count} permissions', {
        count: requiredFeaturesCount,
      }),
      sub: t('agent_orchestrator.authoring.slots.toRunIt', 'To run it'),
      configured: true,
    },
    {
      id: 'sample',
      name: t('agent_orchestrator.authoring.slots.sample', 'Sample input'),
      value: sampleParsed.state === 'invalid'
        ? t('agent_orchestrator.authoring.slots.invalidJson', 'Invalid JSON')
        : sampleParsed.state === 'valid'
          ? t('agent_orchestrator.authoring.slots.valuesCount', '{count} values', {
              count: Object.keys(sampleParsed.value ?? {}).length,
            })
          : t('agent_orchestrator.authoring.slots.empty', 'Empty'),
      sub: t('agent_orchestrator.authoring.tokensCount', '{count} tokens', {
        count: fmtInt(tokens.sampleTokens),
      }),
      configured: sampleOk,
      error: !sampleOk,
    },
  ]

  const missingRequired: string[] = []
  if (!identityOk) missingRequired.push(t('agent_orchestrator.authoring.slots.identity', 'Identity'))
  if (!instructionsOk) missingRequired.push(t('agent_orchestrator.authoring.slots.instructions', 'Instructions'))
  if (!outcomeOk) missingRequired.push(t('agent_orchestrator.authoring.slots.outcome', 'Outcome'))
  if (!sampleOk) missingRequired.push(t('agent_orchestrator.authoring.slots.sample', 'Sample input'))

  const moodTitle =
    editor.testState.phase === 'saving'
      ? t('agent_orchestrator.authoring.test.saving', 'Saving draft…')
      : editor.testState.phase === 'running'
        ? t('agent_orchestrator.authoring.test.running', 'Running draft…')
        : missingRequired.length > 0
          ? t('agent_orchestrator.authoring.stage.notReady', 'Not ready yet')
          : attachmentMismatch.length > 0
            ? t('agent_orchestrator.authoring.attachments.modalityWarningTitle', 'Model modality mismatch')
            : t('agent_orchestrator.authoring.stage.ready', 'Ready')

  const moodSub =
    editor.testState.phase === 'running'
      ? t('agent_orchestrator.authoring.test.runningSub', 'Executing live draft via native runtime')
      : missingRequired.length > 0
        ? t('agent_orchestrator.authoring.stage.needsList', 'Needs: {fields}', {
            fields: missingRequired.join(', '),
          })
        : t('agent_orchestrator.authoring.stage.dropletsHint', 'Each droplet is a selected tool.')

  const slotHelpMap: Record<AuthoringSlotId, { title: string; help: string; tokenBadge?: number }> = {
    identity: {
      title: t('agent_orchestrator.authoring.slots.identity', 'Identity'),
      help: t('agent_orchestrator.authoring.help.identity', 'Name, slug, type, and the kind of result it returns.'),
    },
    instructions: {
      title: t('agent_orchestrator.authoring.slots.instructions', 'Instructions'),
      help: t('agent_orchestrator.authoring.help.instructions', 'What the agent is told on every run.'),
    },
    tools: {
      title: t('agent_orchestrator.authoring.slots.tools', 'Tools'),
      help: t(
        'agent_orchestrator.authoring.help.tools',
        'Read-only tools you are allowed to attach. Each becomes a droplet around the orb.',
      ),
      tokenBadge: tokens.toolsTokens,
    },
    skills: {
      title: t('agent_orchestrator.authoring.slots.skills', 'Skills'),
      help: t(
        'agent_orchestrator.authoring.help.skills',
        'Reusable instruction packs that also bring their read-only tools.',
      ),
      tokenBadge: tokens.skillsTokens,
    },
    attachments: {
      title: t('agent_orchestrator.authoring.slots.attachments', 'Attachments'),
      help: t(
        'agent_orchestrator.authoring.help.attachments',
        'File classes this agent accepts via __files and optional per-agent size caps.',
      ),
    },
    model: {
      title: t('agent_orchestrator.authoring.slots.model', 'Model'),
      help: t(
        'agent_orchestrator.authoring.help.model',
        'Allowlisted provider, model, reasoning effort, and run limits. The model shapes the orb’s palette.',
      ),
    },
    output: {
      title: form.resultKind === 'proposal'
        ? t('agent_orchestrator.authoring.slots.outputAndActions', 'Output & Actions')
        : t('agent_orchestrator.authoring.slots.outcome', 'Outcome'),
      help: form.resultKind === 'proposal'
        ? t(
            'agent_orchestrator.authoring.help.outputProposal',
            'Choose what actions the agent may propose and the typed payload schema.',
          )
        : t(
            'agent_orchestrator.authoring.help.outputResearch',
            'The structured result the agent must return.',
          ),
      tokenBadge: tokens.outcomeTokens,
    },
    facts: {
      title: t('agent_orchestrator.authoring.slots.facts', 'Caseload facts'),
      help: t(
        'agent_orchestrator.authoring.help.facts',
        'Summary tiles on the decision panel. Derived for you if empty.',
      ),
    },
    access: {
      title: t('agent_orchestrator.authoring.slots.access', 'Access'),
      help: t('agent_orchestrator.authoring.help.access', 'Who may run this agent.'),
    },
    sample: {
      title: t('agent_orchestrator.authoring.slots.sample', 'Sample input'),
      help: t('agent_orchestrator.authoring.help.sample', 'The case used when you test the draft.'),
    },
  }

  const activeHeader = slotHelpMap[selectedSlot]
  const canTest = missingRequired.length === 0
  const needsSaveBeforeTest = effectiveMode === 'create' || editor.hasUnsavedChanges || !editor.detail?.draft

  return (
    <form noValidate onSubmit={editor.handleSave} className="space-y-5" data-testid="agent-definition-editor">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <Button asChild variant="ghost" size="sm">
              <Link href="/backend/agents">
                <ArrowLeft className="mr-1 size-4" />
                {t('agent_orchestrator.authoring.backToAgents', 'Back to Agents')}
              </Link>
            </Button>
            {editor.detail?.published ? (
              <StatusBadge variant="success">
                {t('agent_orchestrator.agents.source.uiPublished', 'UI · Published v{version}', {
                  version: editor.detail.published.version,
                })}
              </StatusBadge>
            ) : null}
            {editor.detail?.draft ? (
              <StatusBadge variant="warning">
                {t('agent_orchestrator.agents.source.uiDraft', 'UI · Draft v{version}', {
                  version: editor.detail.draft.version,
                })}
              </StatusBadge>
            ) : null}
            {!editor.detail?.published && !editor.detail?.draft && editor.detail?.latestArchived ? (
              <StatusBadge variant="neutral">
                {t('agent_orchestrator.agents.source.uiArchived', 'UI · Archived')}
              </StatusBadge>
            ) : null}
            {effectiveMode === 'edit' && editor.detail?.draft && editor.hasUnsavedChanges ? (
              <span data-testid="unsaved-changes-badge">
                <StatusBadge variant="info">
                  {t('agent_orchestrator.authoring.status.unsavedBeforePublish', 'Unsaved changes — save before publishing')}
                </StatusBadge>
              </span>
            ) : null}
          </div>
          <div className="flex flex-wrap items-baseline gap-2.5">
            <h1 className="text-xl font-semibold tracking-tight text-foreground">
              {effectiveMode === 'create'
                ? form.label.trim() || t('agent_orchestrator.authoring.createTitle', 'New UI-defined agent')
                : form.label || effectiveAgentId}
            </h1>
            {effectiveAgentId ? (
              <span className="font-mono text-xs text-muted-foreground">{effectiveAgentId}</span>
            ) : null}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="submit"
            size="sm"
            variant="outline"
            disabled={editor.busy || editor.loading || editor.loadError}
            data-testid="save-draft-button"
          >
            <Save className="mr-1.5 size-4" />
            {t('agent_orchestrator.authoring.actions.saveDraft', 'Save draft')}
          </Button>
          {effectiveMode === 'edit' && editor.detail?.draft ? (
            <>
              {editor.hasUnsavedChanges || !sampleOk ? (
                <SimpleTooltip
                  side="bottom"
                  content={
                    editor.hasUnsavedChanges
                      ? t(
                          'agent_orchestrator.authoring.errors.saveBeforePublish',
                          'Save your draft changes before publishing.',
                        )
                      : t('agent_orchestrator.authoring.errors.invalidSampleJson', 'Sample input must be valid JSON')
                  }
                >
                  <span
                    className="inline-flex"
                    tabIndex={0}
                    data-testid="publish-draft-tooltip-trigger"
                  >
                    <Button
                      type="button"
                      variant="default"
                      size="sm"
                      disabled
                      onClick={() => editor.setConfirmKind('publish')}
                      data-testid="publish-draft-button"
                    >
                      <Upload className="mr-1.5 size-4" />
                      {t('agent_orchestrator.authoring.actions.publishVersion', 'Publish v{version}', {
                        version: editor.detail.draft.version,
                      })}
                    </Button>
                  </span>
                </SimpleTooltip>
              ) : (
                <Button
                  type="button"
                  variant="default"
                  size="sm"
                  disabled={editor.busy}
                  onClick={() => editor.setConfirmKind('publish')}
                  data-testid="publish-draft-button"
                >
                  <Upload className="mr-1.5 size-4" />
                  {t('agent_orchestrator.authoring.actions.publishVersion', 'Publish v{version}', {
                    version: editor.detail.draft.version,
                  })}
                </Button>
              )}
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={editor.busy}
                onClick={() => editor.setConfirmKind('discard')}
                data-testid="discard-draft-button"
              >
                <Trash2 className="mr-1.5 size-4" />
                {t('agent_orchestrator.authoring.actions.discardDraft', 'Discard draft')}
              </Button>
            </>
          ) : null}
          {effectiveMode === 'edit' && editor.detail?.published ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={editor.busy}
              onClick={() => editor.setConfirmKind('archive')}
              data-testid="archive-agent-button"
            >
              <Archive className="mr-1.5 size-4" />
              {t('agent_orchestrator.authoring.actions.archive', 'Archive')}
            </Button>
          ) : null}
          {effectiveMode === 'edit' && !editor.detail?.published && !editor.detail?.draft && editor.detail?.latestArchived ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={editor.busy}
              onClick={() => editor.setConfirmKind('delete')}
              data-testid="delete-archived-button"
            >
              <Trash2 className="mr-1.5 size-4" />
              {t('agent_orchestrator.authoring.actions.delete', 'Delete')}
            </Button>
          ) : null}
        </div>
      </div>

      {editor.errorMessage ? (
        <div ref={editor.errorBannerRef} tabIndex={-1} data-testid="editor-error-banner">
          <Alert status="error">
            <AlertTitle>{t('agent_orchestrator.authoring.errors.bannerTitle', 'Unable to save agent definition')}</AlertTitle>
            <AlertDescription>{editor.errorMessage}</AlertDescription>
          </Alert>
        </div>
      ) : null}

      <div className="grid items-start gap-5 xl:grid-cols-[minmax(0,1fr)_420px]">
        <AgentStageRing
          stageRef={stageRef}
          leftSlots={leftSlots}
          rightSlots={rightSlots}
          selectedSlot={selectedSlot}
          onSelectSlot={handleSelectSlot}
          palette={orbPalette}
          temperature={sliderTemp}
          maxSteps={sliderSteps}
          onTemperatureChange={(val) => editor.updateField('temperature', String(val))}
          onMaxStepsChange={(val) => editor.updateField('maxSteps', String(val))}
          manualToolCount={form.tools.length}
          inheritedToolCount={viaCount}
          moodTitle={moodTitle}
          moodSub={moodSub}
          needsSaveBeforeTest={needsSaveBeforeTest}
          canTest={canTest}
          busy={editor.busy}
          testState={editor.testState}
          onSaveAndTest={editor.handleSaveAndTest}
          onCancelTest={editor.handleCancelTest}
          onDismissTestResult={editor.dismissTestResult}
          agentId={effectiveAgentId}
          facts={form.facts}
          disabled={editor.busy}
        />

        <aside
          ref={inspectorRef}
          aria-label={t('agent_orchestrator.authoring.inspector.ariaLabel', 'Agent settings')}
          className="scroll-mt-3 space-y-4 rounded-xl border border-border bg-card p-5"
        >
          <div className="flex items-start justify-between gap-2 border-b border-border pb-3">
            <div className="min-w-0">
              <h2 className="text-base font-semibold text-foreground">{activeHeader.title}</h2>
              <p className="mt-0.5 text-xs text-muted-foreground">{activeHeader.help}</p>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              {typeof activeHeader.tokenBadge === 'number' && activeHeader.tokenBadge > 0 ? (
                <Tag variant="neutral" className="font-mono text-xs">
                  {t('agent_orchestrator.authoring.tokensShort', '{count} tok', {
                    count: fmtInt(activeHeader.tokenBadge),
                  })}
                </Tag>
              ) : null}
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="xl:hidden"
                onClick={() => stageRef.current?.scrollIntoView({ block: 'start', behavior: 'smooth' })}
              >
                {t('agent_orchestrator.authoring.inspector.backToOrb', 'Orb')}
              </Button>
            </div>
          </div>

          {selectedSlot === 'identity' ? (
            <IdentityInspector
              mode={effectiveMode}
              form={form}
              fieldErrors={editor.fieldErrors}
              disabled={editor.busy}
              onChange={editor.updateField}
              onResultKindChange={editor.handleResultKindChange}
            />
          ) : null}

          {selectedSlot === 'instructions' ? (
            <InstructionsInspector
              form={form}
              tokens={tokens}
              fieldErrors={editor.fieldErrors}
              disabled={editor.busy}
              onChange={editor.updateField}
            />
          ) : null}

          {selectedSlot === 'tools' ? (
            <ToolsInspector
              form={form}
              catalogTools={catalog.tools}
              inheritedTools={inheritedTools}
              disabled={editor.busy}
              onChange={editor.updateField}
            />
          ) : null}

          {selectedSlot === 'skills' ? (
            <SkillsInspector
              form={form}
              catalogSkills={catalog.skills}
              disabled={editor.busy}
              onChange={editor.updateField}
            />
          ) : null}

          {selectedSlot === 'attachments' ? (
            <AttachmentsInspector
              form={form}
              catalog={catalog}
              fieldErrors={editor.fieldErrors}
              disabled={editor.busy}
              onChange={editor.updateField}
            />
          ) : null}

          {selectedSlot === 'model' ? (
            <ModelInspector
              form={form}
              catalog={catalog}
              fieldErrors={editor.fieldErrors}
              disabled={editor.busy}
              onChange={editor.updateField}
            />
          ) : null}

          {selectedSlot === 'output' ? (
            <OutputAndActionsInspector
              form={form}
              catalogActions={catalog.allowedActions}
              disabled={editor.busy}
              onActionScopeModeChange={editor.handleActionScopeModeChange}
              onAllowedActionsChange={editor.handleAllowedActionsChange}
              onOutcomeSchemaChange={editor.updateOutcomeSchema}
              onOutcomeJsonTextChange={(text) => editor.updateField('outcomeSchemaText', text)}
              pendingVisualFields={editor.pendingVisualFields}
              onPendingVisualFieldsChange={editor.setPendingVisualFields}
            />
          ) : null}

          {selectedSlot === 'facts' ? (
            form.resultKind === 'proposal' ? (
              <FactsEditor
                facts={form.facts}
                onChange={(next) => editor.updateField('facts', next)}
                disabled={editor.busy}
                checkPath={(fact) => hasFactPathInForm(form, fact)}
              />
            ) : (
              <EmptyState
                title={t('agent_orchestrator.authoring.facts.proposalOnlyTitle', 'Proposal agents only')}
                description={t(
                  'agent_orchestrator.authoring.facts.proposalOnlyDesc',
                  'Caseload decision tiles apply only when Result kind is set to Proposal.',
                )}
              />
            )
          ) : null}

          {selectedSlot === 'access' ? (
            <AccessInspector
              form={form}
              availableFeatures={catalog.availableFeatures ?? []}
              catalogTools={catalog.tools}
              inheritedTools={inheritedTools}
              fieldErrors={editor.fieldErrors}
              disabled={editor.busy}
              onChange={editor.updateField}
            />
          ) : null}

          {selectedSlot === 'sample' ? (
            <SampleInputInspector
              form={form}
              sampleTokens={tokens.sampleTokens}
              fieldErrors={editor.fieldErrors}
              disabled={editor.busy}
              onChange={editor.updateField}
            />
          ) : null}
        </aside>
      </div>

      {editor.confirmKind ? (
        <AuthoringConfirmDialog
          open={editor.confirmKind !== null}
          kind={editor.confirmKind}
          agentId={effectiveAgentId}
          version={editor.detail?.draft?.version}
          hasDraft={Boolean(editor.detail?.draft)}
          busy={editor.busy}
          onOpenChange={(open) => {
            if (!open) editor.setConfirmKind(null)
          }}
          onConfirm={editor.handleConfirmAction}
        />
      ) : null}
    </form>
  )
}
