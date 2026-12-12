import type { EntityManager } from '@mikro-orm/postgresql'
import { recomputeFromEvent } from '../lib/processes/processProjection'

export const metadata = {
  event: 'workflows.instance.started',
  persistent: true,
  id: 'agent_orchestrator:process-workflow-started',
}

export default async function handle(
  payload: unknown,
  ctx: { resolve: <T = unknown>(name: string) => T },
): Promise<void> {
  const record = (payload ?? {}) as Record<string, unknown>
  // The process starter saves the initial stage when it links the workflow.
  // A delayed initial event must not overwrite progress already projected.
  if (typeof record.fromStepId !== 'string') return
  const em = (ctx.resolve('em') as EntityManager).fork()
  await recomputeFromEvent(
    em,
    { ...record, workflowInstanceId: record.id },
    {
      createIfMissing: false,
      stageHint: typeof record.stepId === 'string' ? record.stepId : null,
      workflowId: typeof record.workflowId === 'string' ? record.workflowId : null,
      workflowVersion:
        record.version == null ? null : String(record.version),
    },
  )
}
