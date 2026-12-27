import { z } from 'zod'
import type { AgentPendingResult } from '../../data/validators'
import type { AgentDeferredDisposition, AgentRunAs } from './persistence'

/**
 * Settlement input of a run waiting on an external runtime, kept in the run's
 * (encrypted) `output` while `status = 'waiting_external'`; `complete()` /
 * `fail()` replace it with the settled result.
 *
 * Only what settlement consumes once and never queries lives here: the
 * execution identity the settling writes are attributed to and the
 * INVOKE_AGENT disposition snapshot for a proposal agent. Operational fields
 * the sweeper, the tool gateway and `cancel()` read are columns on
 * `agent_runs`: `external_runner`, `external_expires_at`,
 * `external_claimed_at` (plus the existing `external_run_id`).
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
  external: z.object({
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
  userId: string
  runAs?: AgentRunAs | null
  disposition?: AgentDeferredDisposition | null
}): ExternalRunState {
  return {
    kind: 'pending',
    external: {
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

export function toPendingResult(input: { runId: string; externalRunId: string; expiresAt: Date }): AgentPendingResult {
  return { kind: 'pending', runId: input.runId, externalRunId: input.externalRunId, expiresAt: input.expiresAt.toISOString() }
}
