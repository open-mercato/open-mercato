import { z } from 'zod'
import type { AgentPendingResult } from '../../data/validators'
import type { AgentDeferredDisposition, AgentRunAs } from './persistence'

/**
 * State of a run waiting on an external runtime, kept in the run's existing
 * (encrypted) `output` jsonb column while `status = 'waiting_external'`. AO takes
 * no DDL for this feature (spec: "Migration & backward compatibility"), and the
 * pending result IS the run's output until it settles; `complete()` / `fail()`
 * replace it with the settled result.
 *
 * Besides the public pending result it carries what settlement needs later and
 * cannot recover otherwise: the runner key (for `cancel()`), the execution
 * identity the settling writes are attributed to, and the INVOKE_AGENT
 * disposition config for a proposal agent.
 */
const reviewSchema = z
  .object({
    assignedTo: z.string().nullable().optional(),
    assignedToRoles: z.array(z.string()).nullable().optional(),
    priority: z.string().nullable().optional(),
    deadlineDuration: z.string().nullable().optional(),
    reminders: z.array(z.object({ offset: z.string() })).nullable().optional(),
  })
  .passthrough()

const onResultSchema = z.union([
  z.object({ alwaysAsk: z.literal(true) }),
  z.object({ autoApproveThreshold: z.number(), autoApproveMargin: z.number().optional() }),
])

export const externalRunStateSchema = z.object({
  kind: z.literal('pending'),
  runId: z.string().uuid(),
  externalRunId: z.string().min(1),
  expiresAt: z.string().datetime({ offset: true }),
  external: z.object({
    runner: z.string().min(1),
    userId: z.string(),
    runAs: z
      .object({ agentUserId: z.string(), onBehalfOfUserId: z.string().nullable().optional() })
      .nullable()
      .optional(),
    disposition: z.object({ onResult: onResultSchema, review: reviewSchema.optional() }).nullable().optional(),
  }),
})

export type ExternalRunState = z.infer<typeof externalRunStateSchema>

export function buildExternalRunState(input: {
  runId: string
  externalRunId: string
  expiresAt: Date
  runner: string
  userId: string
  runAs?: AgentRunAs | null
  disposition?: AgentDeferredDisposition | null
}): ExternalRunState {
  return {
    kind: 'pending',
    runId: input.runId,
    externalRunId: input.externalRunId,
    expiresAt: input.expiresAt.toISOString(),
    external: {
      runner: input.runner,
      userId: input.userId,
      runAs: input.runAs ? { agentUserId: input.runAs.agentUserId, onBehalfOfUserId: input.runAs.onBehalfOfUserId ?? null } : null,
      disposition: input.disposition
        ? { onResult: input.disposition.onResult, ...(input.disposition.review ? { review: { ...input.disposition.review } } : {}) }
        : null,
    },
  }
}

export function readExternalRunState(output: unknown): ExternalRunState | null {
  const parsed = externalRunStateSchema.safeParse(output)
  return parsed.success ? parsed.data : null
}

export function toPendingResult(state: ExternalRunState): AgentPendingResult {
  return { kind: 'pending', runId: state.runId, externalRunId: state.externalRunId, expiresAt: state.expiresAt }
}
