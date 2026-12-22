import type { AwilixContainer } from 'awilix'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  mapAgentObjectRunnerError,
  resolveOptionalAgentObjectRunner,
  type AgentObjectRefusal,
  type AgentObjectRunnerAuthContext,
} from '@open-mercato/shared/lib/ai/agent-object-runner'
import { emailThreadSummaryOutputSchema, type EmailThreadSummaryOutput } from '../data/validators'
import {
  EMAIL_THREAD_SUMMARY_AGENT_ID,
  EMAIL_THREAD_SUMMARY_SCHEMA_NAME,
  EMAIL_THREAD_SUMMARY_TIMEOUT_MS,
} from './emailThreadSummary'

const logger = createLogger('customers').child({ component: 'email-thread-summary' })

export type EmailThreadSummaryRunInput = {
  container: AwilixContainer
  prompt: string
  authContext: AgentObjectRunnerAuthContext
  interactionId: string
  entityId: string
  messageCount: number
}

export type EmailThreadSummaryRunResult =
  | { ok: true; output: EmailThreadSummaryOutput }
  | { ok: false; reason: AgentObjectRefusal }

function readErrorShape(error: unknown): { errorName: string; code: string | null } {
  if (typeof error !== 'object' || error === null) return { errorName: 'unknown', code: null }
  const name: unknown = Reflect.get(error, 'name')
  const code: unknown = Reflect.get(error, 'code')
  return {
    errorName: typeof name === 'string' ? name : 'unknown',
    code: typeof code === 'string' ? code : null,
  }
}

/**
 * Runs the tool-less summarizer agent through the shared object-runner port.
 *
 * Error hygiene: AI SDK errors carry email text (a schema failure embeds the
 * model output in its message, an API error holds the prompt in its request
 * body, causes are folded into the serialized error). The caught error object
 * is therefore never logged or reported: only its name and code are.
 */
export async function runEmailThreadSummary(input: EmailThreadSummaryRunInput): Promise<EmailThreadSummaryRunResult> {
  const shape = {
    interactionId: input.interactionId,
    entityId: input.entityId,
    messageCount: input.messageCount,
  }
  const runner = resolveOptionalAgentObjectRunner(input.container)
  if (!runner) return { ok: false, reason: 'unavailable' }

  logger.info('Email thread summary model call', { ...shape, actorUserId: input.authContext.userId })
  try {
    const result = await runner.runObject({
      agentId: EMAIL_THREAD_SUMMARY_AGENT_ID,
      input: input.prompt,
      schemaName: EMAIL_THREAD_SUMMARY_SCHEMA_NAME,
      outputSchema: emailThreadSummaryOutputSchema,
      container: input.container,
      authContext: input.authContext,
      abortSignal: AbortSignal.timeout(EMAIL_THREAD_SUMMARY_TIMEOUT_MS),
    })
    const parsed = emailThreadSummaryOutputSchema.safeParse(result.object)
    if (!parsed.success) {
      logger.warn('Email thread summary output rejected', { ...shape, errorName: 'ZodError', code: 'schema_rejected' })
      getTelemetryRuntime()?.reportError(new Error('[internal] email_thread_summary_failed'), {
        module: 'customers',
        code: 'customers.email_thread_summary_failed',
        attributes: { code: 'schema_rejected', errorName: 'ZodError' },
      })
      return { ok: false, reason: 'failed' }
    }
    return { ok: true, output: parsed.data }
  } catch (error) {
    const reason = mapAgentObjectRunnerError(error)
    const { errorName, code } = readErrorShape(error)
    logger.warn('Email thread summary model call refused', { ...shape, reason, errorName, code })
    if (reason === 'failed') {
      getTelemetryRuntime()?.reportError(new Error('[internal] email_thread_summary_failed'), {
        module: 'customers',
        code: 'customers.email_thread_summary_failed',
        attributes: { code: code ?? undefined, errorName },
      })
    }
    return { ok: false, reason }
  }
}
