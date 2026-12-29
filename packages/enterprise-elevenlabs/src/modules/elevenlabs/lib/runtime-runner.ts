import type { EntityManager } from '@mikro-orm/postgresql'
import { z } from 'zod'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type { AgentRegistryEntry } from '@open-mercato/enterprise/modules/agent_orchestrator/lib/sdk/defineAgent'
import {
  registerAgentRuntimeRunner,
  type AgentRunnerStartCtx,
  type AgentRunnerStartResult,
  type AgentRuntimeRunner,
  type ExternalRunRef,
} from '@open-mercato/enterprise/modules/agent_orchestrator/lib/runtime/runnerRegistry'
import { withAuditedCommand } from '@open-mercato/enterprise/modules/agent_orchestrator/lib/identity/agentWriteScope'
import { ElevenLabsAgentBinding, ElevenLabsConversation } from '../data/entities'
import { BINDING_KEY_PATTERN } from '../data/validators'
import type { CreateConversationInput, CreateConversationResult } from '../commands/conversations'
import { buildCallPhaseProgress, ELEVENLABS_RUNNER_KEY } from './conversation-settings'
import { cancelConversationForRun, executeConversationCommand, type ConversationContext, type ServiceResolver } from './conversation-service'
import { inviteeInputSchema, resolveInvitee, type InviteeCaller } from './invitee'
import { resolveDynamicVariables, subjectInputSchema, variablesInputSchema } from './variables'

const logger = createLogger('elevenlabs').child({ component: 'runtime-runner' })

/** Input of `elevenlabs.voice_conversation` (and of any agent declared with `externalRunner: 'elevenlabs'`). */
export const voiceConversationInputSchema = z
  .object({
    bindingKey: z.string().trim().regex(BINDING_KEY_PATTERN).optional(),
    bindingId: z.uuid().optional(),
    subject: subjectInputSchema.optional(),
    variables: variablesInputSchema.optional(),
    invitee: inviteeInputSchema.optional(),
  })
  .refine((value) => Boolean(value.bindingKey || value.bindingId), {
    message: 'bindingKey or bindingId is required',
    path: ['bindingKey'],
  })
export type VoiceConversationInput = z.infer<typeof voiceConversationInputSchema>

const ELEVENLABS_RUNNER_ERROR_BRAND = Symbol.for('open-mercato.elevenlabs.runner-error')

export type ElevenLabsRunnerErrorCode = 'invalid_input' | 'binding_not_found' | 'binding_agent_mismatch' | 'invitee_required'

export class ElevenLabsRunnerError extends Error {
  readonly [ELEVENLABS_RUNNER_ERROR_BRAND] = true

  constructor(readonly code: ElevenLabsRunnerErrorCode) {
    super(`[internal] elevenlabs_runner_${code}`)
    this.name = 'ElevenLabsRunnerError'
  }
}

/** Matches runner errors thrown by another bundled copy of this module (the runner is registered at bootstrap). */
export function isElevenLabsRunnerError(error: unknown): error is ElevenLabsRunnerError {
  if (error instanceof ElevenLabsRunnerError) return true
  return typeof error === 'object' && error !== null
    && (error as Record<PropertyKey, unknown>)[ELEVENLABS_RUNNER_ERROR_BRAND] === true
}

export type ElevenLabsRunnerDeps = {
  createContainer?: () => Promise<ServiceResolver>
}

function callerOf(ctx: AgentRunnerStartCtx): InviteeCaller | null {
  const invoker = ctx.invoker
  if (!invoker) return ctx.userId ? { kind: 'user', userId: ctx.userId } : null
  if (invoker.kind === 'user') return { kind: 'user', userId: invoker.userId }
  if (invoker.kind === 'api_key') return { kind: 'api_key', apiKeyId: invoker.apiKeyId, ownerUserId: invoker.ownerUserId }
  if (invoker.kind === 'workflow') return { kind: 'workflow', actingUserId: invoker.actingUserId }
  return { kind: 'agent_token', agentUserId: invoker.agentUserId, onBehalfOfUserId: invoker.onBehalfOfUserId }
}

async function findBinding(
  em: EntityManager,
  input: VoiceConversationInput,
  scope: { tenantId: string; organizationId: string },
): Promise<ElevenLabsAgentBinding | null> {
  const where = input.bindingId
    ? { id: input.bindingId, tenantId: scope.tenantId, organizationId: scope.organizationId, deletedAt: null }
    : { key: input.bindingKey!, tenantId: scope.tenantId, organizationId: scope.organizationId, deletedAt: null }
  return findOneWithDecryption(em, ElevenLabsAgentBinding, where, undefined, scope)
}

/**
 * The ElevenLabs runtime runner (AO runner key `elevenlabs`). `start()` opens a browser conversation
 * in `requested` and hands the run to AO as `pending`; the conversation id is the external run id.
 * The deadline AO stores is ring timeout + max duration + grace, a backstop behind the package's own
 * ring-timeout job and post-call fallback.
 */
export function createElevenLabsRuntimeRunner(deps: ElevenLabsRunnerDeps = {}): AgentRuntimeRunner {
  const createContainer = deps.createContainer ?? (async () => (await createRequestContainer()) as unknown as ServiceResolver)
  return {
    key: ELEVENLABS_RUNNER_KEY,
    async start(entry: AgentRegistryEntry, rawInput: unknown, ctx: AgentRunnerStartCtx): Promise<AgentRunnerStartResult> {
      const parsed = voiceConversationInputSchema.safeParse(rawInput ?? {})
      if (!parsed.success) throw new ElevenLabsRunnerError('invalid_input')
      const input = parsed.data
      const scope = { tenantId: ctx.tenantId, organizationId: ctx.organizationId }
      const container = await createContainer()
      const em = container.resolve<EntityManager>('em').fork()
      const binding = await findBinding(em, input, scope)
      if (!binding || !binding.isActive) throw new ElevenLabsRunnerError('binding_not_found')
      if (binding.aoAgentId !== entry.id) throw new ElevenLabsRunnerError('binding_agent_mismatch')

      let invitee: ReturnType<typeof resolveInvitee>
      try {
        invitee = resolveInvitee(input.invitee, callerOf(ctx))
      } catch {
        throw new ElevenLabsRunnerError('invitee_required')
      }
      const subject = input.subject ?? null
      const variables = input.variables ?? {}
      const context: ConversationContext = {
        variables,
        subject,
        dynamicVariables: resolveDynamicVariables(binding.variableMapping ?? {}, { subject, variables }),
        workflowInstanceId: ctx.workflowInstanceId ?? null,
      }
      const created = await withAuditedCommand(() =>
        executeConversationCommand<CreateConversationInput, CreateConversationResult>(
          container,
          'elevenlabs.conversation.create',
          {
            tenantId: scope.tenantId,
            organizationId: scope.organizationId,
            bindingId: binding.id,
            agentRunId: ctx.runId,
            inviteeKind: invitee.kind,
            inviteeRef: invitee.ref,
            subject: subject ? { entityType: subject.entityType, id: subject.id } : null,
            context: context as unknown as Record<string, unknown>,
          },
          scope,
        ),
      )
      return {
        kind: 'pending',
        externalRunId: created.conversationId,
        expiresAt: new Date(created.callDeadline),
        progress: buildCallPhaseProgress('ringing', created.conversationId, { bindingId: binding.id }),
      }
    },
    async cancel(run: ExternalRunRef, reason: string): Promise<void> {
      try {
        const container = await createContainer()
        const em = container.resolve<EntityManager>('em').fork()
        const conversation = await findOneWithDecryption(
          em,
          ElevenLabsConversation,
          { id: run.externalRunId, tenantId: run.tenantId, organizationId: run.organizationId },
          undefined,
          { tenantId: run.tenantId, organizationId: run.organizationId },
        )
        if (!conversation) return
        await cancelConversationForRun(container, conversation, reason)
      } catch (error) {
        logger.warn('cancelling the conversation of an AO run failed', {
          runId: run.runId,
          err: error instanceof Error ? error.message : String(error),
        })
        getTelemetryRuntime()?.reportError(error, { module: 'elevenlabs', code: 'elevenlabs.runner_cancel_failed', attributes: { runId: run.runId } })
      }
    },
  }
}

const RUNNER_GLOBAL_KEY = Symbol.for('@open-mercato/enterprise-elevenlabs/runtime-runner')
type RunnerGlobals = typeof globalThis & { [RUNNER_GLOBAL_KEY]?: AgentRuntimeRunner }

/**
 * Registers the runner once per process. The instance lives on `globalThis` because a Next.js build
 * may load this module twice, and AO refuses a second, different runner under the same key.
 */
export function ensureElevenLabsRunnerRegistered(): void {
  const globals = globalThis as RunnerGlobals
  const runner = (globals[RUNNER_GLOBAL_KEY] ??= createElevenLabsRuntimeRunner())
  try {
    registerAgentRuntimeRunner(runner)
  } catch (error) {
    logger.warn('ElevenLabs runtime runner registration failed', { err: error instanceof Error ? error.message : String(error) })
  }
}
