import type {
  AgentObjectRunner,
  AgentObjectRunnerInput,
} from '@open-mercato/shared/lib/ai/agent-object-runner'

/**
 * Implements the shared agent object runner port on top of `runAiAgentObject`.
 *
 * The runtime is imported lazily so registering this adapter keeps DI bootstrap
 * light. Every call is a toolless `generateObject` run whose trace is never
 * persisted: the port carries no way to ask for tools, a run trace or a model,
 * and this adapter passes none. Runtime errors are rethrown untouched and are
 * neither logged nor reported here, because the prompt may hold private data
 * and the caller owns what is safe to record.
 */
export function createAgentObjectRunnerAdapter(): AgentObjectRunner {
  return {
    async runObject<TOutput>(input: AgentObjectRunnerInput<TOutput>): Promise<{ object: TOutput }> {
      const { runAiAgentObject } = await import('./agent-runtime')
      const result = await runAiAgentObject<unknown>({
        agentId: input.agentId,
        input: input.input,
        authContext: input.authContext,
        container: input.container,
        abortSignal: input.abortSignal,
        output: { schemaName: input.schemaName, schema: input.outputSchema, mode: 'generate' },
        trace: { persist: false },
      })
      if (result.mode !== 'generate') {
        throw new Error('[internal] Agent object runner received a non-generate result')
      }
      return { object: result.object as TOutput }
    },
  }
}
