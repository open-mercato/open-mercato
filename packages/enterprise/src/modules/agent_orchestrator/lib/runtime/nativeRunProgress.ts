import { desanitizeToolNameForDisplay } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/agent-tools'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { emitAgentOrchestratorEvent } from '../../events'
import type { AgentRunCtx } from './persistence'

const logger = createLogger('agent_orchestrator').child({ component: 'native-run-progress' })

const MAX_TOOL_NAMES = 10

export type NativeRunProgressStage =
  | 'started'
  | 'thinking'
  | 'tools_started'
  | 'tools_finished'
  | 'validating'
  | 'repairing'

export type NativeRunProgressDetail = {
  stepIndex?: number
  toolNames?: string[]
}

export type NativeRunProgressReporter = {
  report: (stage: NativeRunProgressStage, detail?: NativeRunProgressDetail) => void
  modelCallStarted: (event: { stepNumber: number }) => void
  modelCallEnded: (event: { content: ReadonlyArray<unknown> }) => void
  stepFinished: (event: unknown) => void
}

/**
 * Live narration of one native run for the person who started it. Active only
 * when the caller asked for it (`progressClientRunId`), so workflows, evals and
 * API callers emit nothing. The payload is metadata only — never input, output
 * or prompt text — and `recipientUserId` keeps the SSE frame to that one user.
 * Tool names are limited to the agent's own tools, because a name the model
 * invented is model output.
 */
export function createNativeRunProgressReporter(options: {
  ctx: AgentRunCtx
  agentId: string
  runId: string
  maxSteps: number | null
  toolIds: readonly string[]
}): NativeRunProgressReporter | null {
  const { ctx, agentId, runId, maxSteps } = options
  const clientRunId = ctx.progressClientRunId
  if (!clientRunId || !ctx.userId) return null
  const knownTools = new Set(options.toolIds)
  let sequence = 0
  let currentStep = 0

  const toToolNames = (calls: ReadonlyArray<unknown>): string[] => {
    const names = calls.flatMap((call) => {
      const name = (call as { toolName?: unknown } | null)?.toolName
      if (typeof name !== 'string') return []
      const toolId = desanitizeToolNameForDisplay(name)
      return knownTools.has(toolId) ? [toolId] : []
    })
    return names.slice(0, MAX_TOOL_NAMES)
  }

  const warn = (err: unknown): void => {
    logger.warn('run.progress emit failed', { runId, error: err instanceof Error ? err.message : String(err) })
  }

  const report: NativeRunProgressReporter['report'] = (stage, detail = {}) => {
    sequence += 1
    try {
      void Promise.resolve(
        emitAgentOrchestratorEvent('agent_orchestrator.run.progress', {
          id: runId,
          runId,
          agentId,
          tenantId: ctx.tenantId,
          organizationId: ctx.organizationId,
          recipientUserId: ctx.userId,
          clientRunId,
          sequence,
          stage,
          stepIndex: detail.stepIndex ?? currentStep,
          maxSteps,
          ...(detail.toolNames ? { toolNames: detail.toolNames } : {}),
        }),
      ).catch(warn)
    } catch (err) {
      warn(err)
    }
  }

  return {
    report,
    modelCallStarted: (event) => {
      currentStep = event.stepNumber
      report('thinking')
    },
    modelCallEnded: (event) => {
      const toolNames = toToolNames(
        event.content.filter((part) => (part as { type?: unknown } | null)?.type === 'tool-call'),
      )
      if (toolNames.length > 0) report('tools_started', { toolNames })
    },
    stepFinished: (event) => {
      const toolNames = toToolNames((event as { toolCalls?: unknown[] } | null)?.toolCalls ?? [])
      if (toolNames.length > 0) report('tools_finished', { toolNames })
    },
  }
}
