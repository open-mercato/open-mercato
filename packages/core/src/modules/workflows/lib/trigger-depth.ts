import { AsyncLocalStorage } from 'node:async_hooks'

// CommandBus emits events inside its caller's asynchronous context. EMIT_EVENT
// also carries the depth on the wire for durable delivery in another process.
const depth = new AsyncLocalStorage<number>()
export const MAX_WORKFLOW_TRIGGER_DEPTH = 8

function readDepth(value: unknown): number {
  const count = value && typeof value === 'object' && Object.hasOwn(value, 'depth')
    ? (value as Record<string, unknown>).depth : null
  return typeof count === 'number' && Number.isSafeInteger(count) && count > 0 ? count : 0
}

export function workflowTriggerDepth(context: Record<string, unknown> | null | undefined): number {
  return Math.max(depth.getStore() ?? 0, readDepth(context?.__trigger))
}

export function eventTriggerDepth(payload: Record<string, unknown>): number {
  return Math.max(depth.getStore() ?? 0, readDepth(payload._workflow))
}

export function withWorkflowTriggerDepth<T>(context: Record<string, unknown> | null | undefined, run: () => T): T {
  return depth.run(workflowTriggerDepth(context), run)
}
