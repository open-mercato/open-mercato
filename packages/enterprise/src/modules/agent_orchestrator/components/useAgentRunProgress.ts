"use client"

import * as React from 'react'
import { useAppEvent } from '@open-mercato/ui/backend/injection/useAppEvent'
import type { NativeRunProgressStage } from '../lib/runtime/nativeRunProgress'

const MAX_TOOL_ROWS = 20

export type AgentRunProgressTool = {
  key: string
  toolName: string
  stepIndex: number
  finished: boolean
}

export type AgentRunProgress = {
  runId: string | null
  stage: NativeRunProgressStage | null
  stepIndex: number
  maxSteps: number | null
  tools: AgentRunProgressTool[]
  sequence: number
}

const EMPTY_PROGRESS: AgentRunProgress = {
  runId: null,
  stage: null,
  stepIndex: 0,
  maxSteps: null,
  tools: [],
  sequence: 0,
}

export function createClientRunId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  return '10000000-1000-4000-8000-100000000000'.replace(/[018]/g, (digit) =>
    (Number(digit) ^ (Math.floor(Math.random() * 16) >> (Number(digit) / 4))).toString(16),
  )
}

type ProgressPayload = {
  clientRunId?: unknown
  runId?: unknown
  stage?: NativeRunProgressStage
  stepIndex?: unknown
  maxSteps?: unknown
  toolNames?: unknown
  sequence?: unknown
}

function applyTools(
  tools: AgentRunProgressTool[],
  toolNames: string[],
  stepIndex: number,
  finished: boolean,
): AgentRunProgressTool[] {
  const next = [...tools]
  toolNames.forEach((toolName, position) => {
    const key = `${stepIndex}:${position}:${toolName}`
    const row = { key, toolName, stepIndex, finished }
    const existing = next.findIndex((entry) => entry.key === key)
    if (existing === -1) next.push(row)
    else if (finished) next[existing] = row
  })
  return next.slice(-MAX_TOOL_ROWS)
}

/**
 * Folds the `agent_orchestrator.run.progress` frames of one request, matched by
 * the `clientRunId` the browser sent with it. Delivery is at-most-once, so the
 * state tolerates missing and reordered frames; the HTTP response stays the
 * source of truth for the outcome.
 */
export function useAgentRunProgress(clientRunId: string | null): AgentRunProgress {
  const [state, setState] = React.useState<{ clientRunId: string | null; progress: AgentRunProgress }>({
    clientRunId,
    progress: EMPTY_PROGRESS,
  })

  useAppEvent(
    'agent_orchestrator.run.progress',
    (event) => {
      const payload = event.payload as ProgressPayload | undefined
      if (!clientRunId || !payload?.stage || payload.clientRunId !== clientRunId) return
      const stage = payload.stage
      const sequence = typeof payload.sequence === 'number' ? payload.sequence : 0
      const stepIndex = typeof payload.stepIndex === 'number' ? payload.stepIndex : 0
      const toolNames = Array.isArray(payload.toolNames)
        ? payload.toolNames.filter((name): name is string => typeof name === 'string')
        : []
      setState((current) => {
        const previous = current.clientRunId === clientRunId ? current.progress : EMPTY_PROGRESS
        const isNewest = sequence >= previous.sequence
        const isToolStage = stage === 'tools_started' || stage === 'tools_finished'
        return {
          clientRunId,
          progress: {
            runId: typeof payload.runId === 'string' ? payload.runId : previous.runId,
            stage: isNewest ? stage : previous.stage,
            stepIndex: isNewest ? stepIndex : previous.stepIndex,
            maxSteps: typeof payload.maxSteps === 'number' ? payload.maxSteps : previous.maxSteps,
            tools: isToolStage
              ? applyTools(previous.tools, toolNames, stepIndex, stage === 'tools_finished')
              : previous.tools,
            sequence: Math.max(sequence, previous.sequence),
          },
        }
      })
    },
    [clientRunId],
  )

  return state.clientRunId === clientRunId ? state.progress : EMPTY_PROGRESS
}
