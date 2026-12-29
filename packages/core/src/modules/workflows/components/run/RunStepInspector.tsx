'use client'

import * as React from 'react'
import { Hourglass } from 'lucide-react'
import { Button } from '@open-mercato/ui/primitives/button'
import { JsonDisplay } from '@open-mercato/ui/backend/JsonDisplay'
import { useT, useLocale } from '@open-mercato/shared/lib/i18n/context'
import { InjectionSpot } from '@open-mercato/ui/backend/injection/InjectionSpot'
import { extensionPoints } from '@open-mercato/core/modules/workflows/extension-points'
import { RunStatusBadge } from './RunStatusBadge'
import { formatRunDuration } from '../../lib/run-duration'
import { localizeStepErrorData } from '../../lib/workflow-failure-message'
import type { RunStepInstanceInput } from '../../lib/run-execution'
import { stepInstanceStatusToRunStatus } from '../../lib/run-execution'
import {
  type WorkflowDeferredAgentSpotContext,
  type WorkflowDeferredAgentSpotPlacement,
} from '../../lib/deferred-agent-spot'
import { formatDisplayDateTime } from '@open-mercato/ui/primitives/date-format'
import { tourAnchorProps } from '@open-mercato/shared/lib/guided-tours/anchor'
import { formatStepSubStatus } from '../../lib/step-sub-status'

export type RunStepInspectorProps = {
  /** The node the author selected on the painted canvas, `null` when nothing is selected. */
  stepId: string | null
  stepLabel?: string | null
  /**
   * Every recorded execution of that step, newest last. A step can run more
   * than once (a loop, a failure route back, a rerun), and collapsing them
   * would hide exactly the attempt an operator is looking for.
   */
  executions: readonly RunStepInstanceInput[]
  /** Sub-workflow instances this step spawned, if any. */
  childInstanceIds?: readonly string[]
  onOpenChildInstance?: (instanceId: string) => void
  isLoading?: boolean
  /** The run being inspected; passed to widgets injected next to an external agent wait. */
  instanceId?: string | null
}

/**
 * Renders whatever the owner of an external agent runtime injects next to a
 * waiting INVOKE_AGENT step (for example a live call status). Renders nothing
 * when no widget is mounted on the spot.
 */
export function DeferredAgentStatusSpot({
  deferredAgent,
  stepId = null,
  instanceId = null,
  placement,
}: {
  deferredAgent: NonNullable<RunStepInstanceInput['deferredAgent']>
  stepId?: string | null
  instanceId?: string | null
  placement: WorkflowDeferredAgentSpotPlacement
}) {
  const context = React.useMemo<WorkflowDeferredAgentSpotContext>(
    () => ({ runId: deferredAgent.runId, state: deferredAgent.state, stepId, instanceId, placement }),
    [deferredAgent.runId, deferredAgent.state, stepId, instanceId, placement],
  )
  return <InjectionSpot spotId={extensionPoints.hosts.deferredAgentStatus.spotId} context={context} />
}

export function ExternalAgentWait({
  deferredAgent,
  stepId = null,
  instanceId = null,
}: {
  deferredAgent: NonNullable<RunStepInstanceInput['deferredAgent']>
  stepId?: string | null
  instanceId?: string | null
}) {
  const t = useT()
  return (
    <div className="mt-3 space-y-2">
      <div
        className="flex flex-wrap items-center gap-2 rounded-md border border-status-info-border bg-status-info-bg px-3 py-2 text-sm text-status-info-text"
        data-testid="workflow-step-waiting-external-agent"
      >
        <Hourglass className="size-4" aria-hidden="true" />
        <span className="font-medium">
          {t('workflows.instance.step.waitingExternalAgent', 'Waiting for external agent')}
        </span>
        {deferredAgent.runId ? (
          <span className="text-xs">
            {t('workflows.instance.step.externalAgentRunId', 'External run ID')}:{' '}
            <span className="font-mono">{deferredAgent.runId}</span>
          </span>
        ) : null}
      </div>
      <DeferredAgentStatusSpot
        deferredAgent={deferredAgent}
        stepId={stepId}
        instanceId={instanceId}
        placement="inspector"
      />
    </div>
  )
}

function ExecutionRecord({
  execution,
  attemptLabel,
  isLatest,
  instanceId,
}: {
  execution: RunStepInstanceInput
  attemptLabel: string | null
  isLatest: boolean
  instanceId: string | null
}) {
  const t = useT()
  const locale = useLocale()
  const duration = formatRunDuration(execution.enteredAt, execution.exitedAt)
  const attempts = typeof execution.retryCount === 'number' ? execution.retryCount + 1 : 1
  const subStatusLabel = formatStepSubStatus(execution.subStatus, t)
  const isRunning = execution.status === 'ACTIVE'

  return (
    <div
      className="rounded-lg border border-border bg-card p-4"
      data-testid="workflow-step-result"
      {...(isLatest ? tourAnchorProps('workflows.instance.step-result', { stepKey: execution.stepId }) : {})}
    >
      <div className="flex flex-wrap items-center gap-2">
        <RunStatusBadge status={stepInstanceStatusToRunStatus(execution.status)} />
        {subStatusLabel ? (
          <span
            className={`inline-flex items-center rounded px-2 py-0.5 text-xs font-medium ${
              isRunning ? 'bg-status-info-bg text-status-info-text' : 'bg-status-neutral-bg text-status-neutral-text'
            }`}
            data-testid="workflow-step-sub-status"
            title={t('workflows.instances.run.inspector.subStatus', 'Progress')}
          >
            {isRunning
              ? subStatusLabel
              : t('workflows.instances.run.inspector.lastSubStatus', 'Last progress: {label}', { label: subStatusLabel })}
          </span>
        ) : null}
        {attemptLabel ? <span className="text-xs text-muted-foreground">{attemptLabel}</span> : null}
        {execution.branchInstanceId ? (
          <span className="text-xs text-muted-foreground">
            {t('workflows.instances.run.inspector.branch', 'Parallel branch')}
          </span>
        ) : null}
      </div>

      <dl className="mt-3 grid grid-cols-2 gap-3 text-sm md:grid-cols-4">
        <div>
          <dt className="text-xs font-medium text-muted-foreground">
            {t('workflows.instances.run.inspector.startedAt', 'Started')}
          </dt>
          <dd className="mt-0.5 text-foreground">
            {execution.enteredAt ? formatDisplayDateTime(execution.enteredAt, locale) : '-'}
          </dd>
        </div>
        <div>
          <dt className="text-xs font-medium text-muted-foreground">
            {t('workflows.instances.run.inspector.endedAt', 'Ended')}
          </dt>
          <dd className="mt-0.5 text-foreground">
            {execution.exitedAt ? formatDisplayDateTime(execution.exitedAt, locale) : '-'}
          </dd>
        </div>
        <div>
          <dt className="text-xs font-medium text-muted-foreground">
            {t('workflows.instances.run.inspector.duration', 'Duration')}
          </dt>
          <dd className="mt-0.5 text-foreground">{duration ?? '-'}</dd>
        </div>
        <div>
          <dt className="text-xs font-medium text-muted-foreground">
            {t('workflows.instances.run.inspector.attempts', 'Attempts')}
          </dt>
          <dd className="mt-0.5 text-foreground">{attempts}</dd>
        </div>
      </dl>

      {execution.deferredAgent ? (
        <ExternalAgentWait deferredAgent={execution.deferredAgent} stepId={execution.stepId} instanceId={instanceId} />
      ) : null}

      <div className="mt-4 space-y-3">
        <JsonDisplay
          data={execution.inputData ?? null}
          title={t('workflows.instances.run.inspector.input', 'Input')}
          maxInitialDepth={1}
        />
        <JsonDisplay
          data={execution.outputData ?? null}
          title={t('workflows.instances.run.inspector.output', 'Output')}
          maxInitialDepth={1}
        />
        {execution.errorData ? (
          <JsonDisplay
            data={localizeStepErrorData(execution.errorData, t)}
            title={t('workflows.instances.run.inspector.error', 'Error')}
            className="border-status-error-border bg-status-error-bg"
            maxInitialDepth={1}
          />
        ) : null}
      </div>
    </div>
  )
}

/**
 * Per-step I/O inspector (spec §8.3): "clicking a node shows its I/O in the
 * inspector … input, output, duration, attempts — from `StepInstance`".
 */
export function RunStepInspector({
  stepId,
  stepLabel,
  executions,
  childInstanceIds = [],
  onOpenChildInstance,
  isLoading = false,
  instanceId = null,
}: RunStepInspectorProps) {
  const t = useT()

  if (!stepId) {
    return (
      <div className="rounded-lg border border-dashed border-border p-6 text-sm text-muted-foreground">
        {t('workflows.instances.run.inspector.empty', 'Select a step on the canvas to inspect its input, output and timing.')}
      </div>
    )
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-baseline gap-2">
        <h3 className="text-base font-semibold text-foreground">{stepLabel || stepId}</h3>
        <span className="font-mono text-xs text-muted-foreground">{stepId}</span>
      </div>

      {childInstanceIds.length > 0 && onOpenChildInstance ? (
        <div className="flex flex-wrap gap-2">
          {childInstanceIds.map((childId) => (
            <Button
              key={childId}
              type="button"
              variant="outline"
              size="sm"
              onClick={() => onOpenChildInstance(childId)}
            >
              {t('workflows.instances.run.inspector.openSubWorkflow', 'Open sub-workflow')} #{childId.slice(0, 8)}
            </Button>
          ))}
        </div>
      ) : null}

      {isLoading ? (
        <p className="text-sm text-muted-foreground">{t('common.loading')}</p>
      ) : executions.length === 0 ? (
        <p className="rounded-lg border border-dashed border-border p-6 text-sm text-muted-foreground">
          {t('workflows.instances.run.inspector.notExecuted', 'This step has not executed in this run.')}
        </p>
      ) : (
        <div className="space-y-3">
          {executions.map((execution, index) => (
            <ExecutionRecord
              key={execution.id ?? `${execution.stepId}-${index}`}
              execution={execution}
              isLatest={index === executions.length - 1}
              instanceId={instanceId}
              attemptLabel={
                executions.length > 1
                  ? t('workflows.instances.run.inspector.execution', 'Execution {n}', { n: String(index + 1) })
                  : null
              }
            />
          ))}
        </div>
      )}
    </div>
  )
}

export default RunStepInspector
