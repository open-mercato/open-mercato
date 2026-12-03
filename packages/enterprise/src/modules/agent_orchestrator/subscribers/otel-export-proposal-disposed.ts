import type { EntityManager } from '@mikro-orm/postgresql'
import { enqueueOtelExportForDisposedProposalEvent } from '../lib/trace/otel/disposedProposalExport'

export const metadata = {
  event: 'agent_orchestrator.proposal.disposed',
  persistent: true,
  id: 'agent_orchestrator:otel-export-proposal-disposed',
}

export default async function handle(
  payload: unknown,
  ctx: { resolve: <T = unknown>(name: string) => T },
): Promise<void> {
  const em = (ctx.resolve('em') as EntityManager).fork()
  await enqueueOtelExportForDisposedProposalEvent(em, ctx, payload)
}
