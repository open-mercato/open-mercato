"use client"

import * as React from 'react'
import Link from 'next/link'
import { Archive, ArrowLeft, Play, Save, Trash2, Upload } from 'lucide-react'
import { Alert, AlertDescription, AlertTitle } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import { EmptyState } from '@open-mercato/ui/primitives/empty-state'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import { SimpleTooltip } from '@open-mercato/ui/primitives/tooltip'
import { ErrorMessage, LoadingMessage } from '@open-mercato/ui/backend/detail'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { useAgentDefinitionEditor } from './useAgentDefinitionEditor'
import { IdentityAndToolsSection } from './IdentityAndToolsSection'
import { SkillsActionsModelSection } from './SkillsActionsModelSection'
import { OutcomeSchemaEditor } from './OutcomeSchemaEditor'
import { FactsEditor } from './FactsEditor'
import { ToolPickerDrawer } from './ToolPickerDrawer'
import { AuthoringConfirmDialog } from './AuthoringConfirmDialog'

type AgentDefinitionEditorClientProps = {
  mode: 'create' | 'edit'
  agentId?: string
}

export function AgentDefinitionEditorClient({ mode, agentId }: AgentDefinitionEditorClientProps) {
  const t = useT()
  const [toolDrawerOpen, setToolDrawerOpen] = React.useState(false)
  const editor = useAgentDefinitionEditor(mode, agentId)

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

  const effectiveAgentId = agentId ?? (editor.form.slug ? `custom.${editor.form.slug}` : '')

  return (
    <form onSubmit={editor.handleSave} className="space-y-6" data-testid="agent-definition-editor">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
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
            {mode === 'edit' && editor.detail?.draft && editor.hasUnsavedChanges ? (
              <span data-testid="unsaved-changes-badge">
                <StatusBadge variant="info">
                  {t('agent_orchestrator.authoring.status.unsavedBeforePublish', 'Unsaved changes — save before publishing')}
                </StatusBadge>
              </span>
            ) : null}
          </div>
          <h1 className="text-lg font-semibold text-foreground">
            {mode === 'create'
              ? t('agent_orchestrator.authoring.createTitle', 'New UI-defined agent')
              : editor.form.label || effectiveAgentId}
          </h1>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button type="submit" size="sm" disabled={editor.busy || editor.loading || editor.loadError} data-testid="save-draft-button">
            <Save className="mr-1.5 size-4" />
            {t('agent_orchestrator.authoring.actions.saveDraft', 'Save draft')}
          </Button>
          {mode === 'edit' && editor.detail?.draft ? (
            <>
              <Button asChild variant="outline" size="sm">
                <Link href={`/backend/playground?agent=${encodeURIComponent(effectiveAgentId)}&lifecycle=draft`}>
                  <Play className="mr-1.5 size-4" />
                  {t('agent_orchestrator.authoring.actions.testDraft', 'Test draft in Playground')}
                </Link>
              </Button>
              {editor.hasUnsavedChanges ? (
                <SimpleTooltip
                  side="bottom"
                  content={t(
                    'agent_orchestrator.authoring.errors.saveBeforePublish',
                    'Save your draft changes before publishing.',
                  )}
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
          {mode === 'edit' && editor.detail?.published ? (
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
          {mode === 'edit' && !editor.detail?.published && !editor.detail?.draft && editor.detail?.latestArchived ? (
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

      <IdentityAndToolsSection
        mode={mode}
        form={editor.form}
        inheritedTools={editor.inheritedTools}
        fieldErrors={editor.fieldErrors}
        disabled={editor.busy}
        onChange={editor.updateField}
        onResultKindChange={editor.handleResultKindChange}
        onOpenToolDrawer={() => setToolDrawerOpen(true)}
      />

      <SkillsActionsModelSection
        form={editor.form}
        catalog={editor.catalog}
        fieldErrors={editor.fieldErrors}
        disabled={editor.busy}
        onChange={editor.updateField}
        onAllowedActionsChange={editor.handleAllowedActionsChange}
      />

      <section className="space-y-4 rounded-xl border border-border bg-card p-5">
        <h2 className="text-base font-semibold text-foreground">
          {t('agent_orchestrator.authoring.sections.outcome', 'OUTCOME contract')}
        </h2>
        <OutcomeSchemaEditor
          value={editor.form.outcomeSchema}
          jsonText={editor.form.outcomeSchemaText}
          resultKind={editor.form.resultKind}
          allowedActions={editor.form.allowedActions}
          onChange={editor.updateOutcomeSchema}
          onJsonTextChange={(text) => editor.updateField('outcomeSchemaText', text)}
          onVisualValidityChange={editor.setVisualFieldsValid}
          disabled={editor.busy}
        />
      </section>

      {editor.form.resultKind === 'proposal' ? (
        <section className="space-y-4 rounded-xl border border-border bg-card p-5">
          <h2 className="text-base font-semibold text-foreground">
            {t('agent_orchestrator.authoring.sections.facts', 'Caseload facts (optional)')}
          </h2>
          <FactsEditor
            facts={editor.form.facts}
            onChange={(next) => editor.updateField('facts', next)}
            disabled={editor.busy}
          />
        </section>
      ) : null}

      <ToolPickerDrawer
        open={toolDrawerOpen}
        onOpenChange={setToolDrawerOpen}
        catalogTools={editor.catalog.tools}
        selectedTools={editor.form.tools}
        inheritedTools={editor.inheritedTools}
        onApply={(nextTools) => editor.updateField('tools', nextTools)}
      />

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
