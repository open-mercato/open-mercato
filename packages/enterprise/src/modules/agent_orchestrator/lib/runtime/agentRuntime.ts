import { isOfflineModelReplay, ModelReplayError } from '../eval/modelReplay'
import type { AwilixContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandBus } from '@open-mercato/shared/lib/commands'
import { resolveAgentRegistry } from '../sdk/agentRegistry'
import { type AgentResult } from '../../data/validators'
import { NativeAgentRunner } from './nativeAgentRunner'
import { getCurrentRunId } from './runContext'
import { acquireAgentRunSlot, type AgentRunSlotRelease } from './admission'
import { withAgentActor } from '../identity/agentWriteScope'
import { registerAgentKindNoBypassSubscriber } from '../identity/agentNoBypassSubscriber'
import {
  AgentCallSettingsUnsupportedError,
  AgentNotFoundError,
  AgentRunCancelledError,
  AgentRuntimeUnsupportedError,
  ExternalRunnerUnavailableError,
  ExternalRuntimeNotDeferrableError,
} from './errors'
import { ExternalAgentRunDispatcher } from './externalAgentRunner'
import { getAgentRuntimeRunner } from './runnerRegistry'
import { enforceAgentInvocable } from '../access/agentInvokeAccess'
import { resolveRunAsForAgent } from '../identity/resolveRunAsForAgent'
import type { AgentRunCtx } from './persistence'

export type { AgentRunCtx } from './persistence'

/**
 * Refusals for an external-runtime agent, all raised BEFORE any run row or
 * provider call: an eval replay (no simulation hook until Phase 8), per-call
 * model settings (the hosted runtime owns its model), a nested delegation or a
 * workflow caller that cannot wait for a deferred outcome, and a runner no
 * package registered.
 */
function assertExternalRunAllowed(agentId: string, externalRunner: string | undefined, ctx: AgentRunCtx): void {
  if (isOfflineModelReplay() || ctx.source === 'eval') throw new ModelReplayError('model_replay_unsupported_runtime')
  if (ctx.callSettings && Object.keys(ctx.callSettings).length > 0) throw new AgentCallSettingsUnsupportedError(agentId)
  if (ctx.parentRunId || getCurrentRunId()) throw new ExternalRuntimeNotDeferrableError(agentId)
  if (ctx.workflowInstanceId && ctx.deferrable !== true) throw new ExternalRuntimeNotDeferrableError(agentId)
  if (!externalRunner || !getAgentRuntimeRunner(externalRunner)) {
    throw new ExternalRunnerUnavailableError(agentId, externalRunner ?? null)
  }
}

export type AgentRuntimeDeps = {
  container: AwilixContainer
  commandBus: CommandBus
}

/**
 * Runtime dispatch service: resolves the registered agent entry, applies the
 * cross-runtime protections (admission gate, agent-actor no-bypass scope), and
 * dispatches on `entry.runtime` — `'external'` to {@link ExternalAgentRunDispatcher},
 * and `'native'` to {@link NativeAgentRunner}.
 *
 * The call surface (`agentRuntime.run(agentId, input, ctx)`) is unchanged —
 * callers stay runtime-agnostic.
 */
export class AgentRuntimeService {
  readonly container: AwilixContainer
  private readonly commandBus: CommandBus

  constructor(deps: AgentRuntimeDeps) {
    this.container = deps.container
    this.commandBus = deps.commandBus
  }

  async run(agentId: string, input: unknown, ctx: AgentRunCtx): Promise<AgentResult> {
    const agentRegistry = resolveAgentRegistry(this.container)
    const scope = { tenantId: ctx.tenantId, organizationId: ctx.organizationId }
    const entry =
      ctx.lifecycle === 'draft'
        ? await agentRegistry.getDraft(agentId, scope)
        : await agentRegistry.get(agentId, scope, { includeSensitive: true })
    if (!entry) throw new AgentNotFoundError(agentId)
    await enforceAgentInvocable(this.container, entry, ctx)
    if (entry.runtime === 'external') {
      assertExternalRunAllowed(agentId, entry.externalRunner, ctx)
    } else if (entry.runtime !== 'native') {
      throw new AgentRuntimeUnsupportedError(
        agentId,
        `runtime '${String(entry.runtime)}' is not supported; expected 'native' or 'external'`,
      )
    } else if (entry.resultKind === 'artifact' || entry.files?.enabled) {
      throw new AgentRuntimeUnsupportedError(
        agentId,
        entry.resultKind === 'artifact'
          ? 'artifact outcomes are not yet supported on the native runtime'
          : 'the file plane is not yet supported on the native runtime',
      )
    }
    const runAs = ctx.runAs ?? (await resolveRunAsForAgent(this.container, { agentId, entry, ctx }))
    const effectiveSource = ctx.lifecycle === 'draft' ? 'draft' : ctx.source
    const runCtx: AgentRunCtx = {
      ...ctx,
      ...(runAs && !ctx.runAs ? { runAs } : {}),
      ...(effectiveSource !== undefined ? { source: effectiveSource } : {}),
    }

    // Runtime no-bypass enforcement (Wave 4 Phase 3, layer B-b). When the run is
    // bound to a provisioned agent principal (the caller's `ctx.runAs`, or the
    // agent's own enabled principal resolved above), bind the async-scoped
    // agent-actor context for the WHOLE run and register the fail-closed flush-time
    // subscriber on the EM. From here on any write reaching `em.flush()` that is
    // NOT inside the agent's own audited Command write throws — making a raw
    // `em.flush()` bypass impossible at runtime. Unprincipalled (legacy/playground)
    // runs keep their prior behavior (no actor scope, guard never fires).
    const dispatch = (): Promise<AgentResult> => {
      if (entry.runtime === 'external') {
        return new ExternalAgentRunDispatcher({ container: this.container, commandBus: this.commandBus }).run(entry, input, runCtx)
      }
      const runner = new NativeAgentRunner({
        container: this.container,
        commandBus: this.commandBus,
      })
      return runner.run(agentId, entry, input, runCtx)
    }

    if (ctx.abortSignal?.aborted) {
      throw new AgentRunCancelledError(agentId, ctx.abortSignal.reason)
    }

    // Admission gate (performance hardening Phase 2): bounded global +
    // per-tenant semaphore, acquired BEFORE any DB write so a rejected run
    // leaves no `running` row. Top-level runs only — a nested run (a parent run
    // id on the ctx, or an active in-process run context) executes within its
    // parent's admitted budget; gating it too would livelock `delegate_agent`
    // fan-out at saturation. Covers BOTH runtimes dispatched below.
    const isNestedRun = Boolean(ctx.parentRunId ?? getCurrentRunId())
    let releaseRunSlot: AgentRunSlotRelease | null = null
    if (!isNestedRun) {
      try {
        releaseRunSlot = await acquireAgentRunSlot(ctx.tenantId, ctx.abortSignal)
      } catch (err) {
        if (ctx.abortSignal?.aborted) {
          throw new AgentRunCancelledError(agentId, ctx.abortSignal.reason)
        }
        throw err
      }
    }

    try {
      if (runAs) {
        try {
          registerAgentKindNoBypassSubscriber(this.container.resolve('em') as EntityManager)
        } catch {
          // best-effort registration; the actor scope below still fails closed for
          // any EM that did get the subscriber (the shared request EM).
        }
        return await withAgentActor(
          { agentUserId: runAs.agentUserId, onBehalfOfUserId: runAs.onBehalfOfUserId ?? null },
          dispatch,
        )
      }
      return await dispatch()
    } finally {
      releaseRunSlot?.()
    }
  }
}
