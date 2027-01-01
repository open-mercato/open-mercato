"use client"

import * as React from 'react'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { WebSearchActivity } from './WebSearchActivity'
import { useAgentRunProgress, type AgentRunProgress } from './useAgentRunProgress'

type AgentRunProgressPanelProps = {
  phase: 'saving' | 'running'
  clientRunId: string | null
}

function useElapsedSeconds(): number {
  const [seconds, setSeconds] = React.useState(0)
  React.useEffect(() => {
    const startedAt = Date.now()
    const timer = window.setInterval(() => setSeconds(Math.floor((Date.now() - startedAt) / 1000)), 1000)
    return () => window.clearInterval(timer)
  }, [])
  return seconds
}

function useStageLabel(phase: 'saving' | 'running', progress: AgentRunProgress): string {
  const t = useT()
  if (phase === 'saving') return t('agent_orchestrator.authoring.test.saving', 'Saving draft…')
  switch (progress.stage) {
    case 'started':
      return t('agent_orchestrator.authoring.progress.started', 'Run started')
    case 'thinking':
    case 'tools_finished':
      return t('agent_orchestrator.authoring.progress.thinking', 'Model is working…')
    case 'tools_started':
      return t('agent_orchestrator.authoring.progress.tools', 'Running tools…')
    case 'validating':
      return t('agent_orchestrator.authoring.progress.validating', 'Checking the result…')
    case 'repairing':
      return t('agent_orchestrator.authoring.progress.repairing', 'Repairing the result format…')
    default:
      return t('agent_orchestrator.authoring.test.running', 'Running draft…')
  }
}

export function AgentRunProgressPanel({ phase, clientRunId }: AgentRunProgressPanelProps) {
  const t = useT()
  const progress = useAgentRunProgress(clientRunId)
  const seconds = useElapsedSeconds()
  const stageLabel = useStageLabel(phase, progress)
  const stepNumber = progress.stepIndex + 1

  return (
    <div className="space-y-2" data-testid="agent-run-progress">
      <div className="space-y-2 rounded-xl border border-border bg-muted/50 p-4">
        <div className="flex flex-wrap items-center gap-2">
          <Spinner size="sm" />
          <span className="text-sm font-semibold text-foreground" aria-live="polite" data-testid="agent-run-progress-stage">
            {stageLabel}
          </span>
          {progress.stage ? (
            <span className="text-xs text-muted-foreground">
              {progress.maxSteps
                ? t('agent_orchestrator.authoring.progress.stepOf', 'Step {step} of at most {max}', {
                    step: stepNumber,
                    max: progress.maxSteps,
                  })
                : t('agent_orchestrator.authoring.progress.step', 'Step {step}', { step: stepNumber })}
            </span>
          ) : null}
          <span className="ml-auto font-mono text-xs tabular-nums text-muted-foreground">
            {t('agent_orchestrator.authoring.progress.elapsed', '{seconds}s', { seconds })}
          </span>
        </div>
        {progress.tools.length > 0 ? (
          <ul className="space-y-1">
            {progress.tools.map((tool) => (
              <li key={tool.key} className="flex items-center gap-2">
                <StatusBadge variant={tool.finished ? 'success' : 'info'}>
                  {tool.finished
                    ? t('agent_orchestrator.authoring.progress.toolDone', 'Done')
                    : t('agent_orchestrator.authoring.progress.toolRunning', 'Running')}
                </StatusBadge>
                <span className="min-w-0 truncate font-mono text-xs text-foreground">{tool.toolName}</span>
              </li>
            ))}
          </ul>
        ) : null}
      </div>
      {progress.runId ? <WebSearchActivity runId={progress.runId} requireRunMatch /> : null}
    </div>
  )
}
