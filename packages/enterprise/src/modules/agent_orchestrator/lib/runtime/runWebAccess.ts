import type { AgentRunCtx } from './persistence'
import { classifyToolDataFlow } from './toolDataFlow'

/**
 * What a run has seen so far, as far as web access is concerned. One object is
 * shared by a run and all of its sub-agent runs: what either side reads can
 * reach the other through a delegation input or result.
 */
export type RunWebAccess = {
  /** Set once workspace data reached the run; never cleared. */
  privateDataRead: boolean
  /** True when a signed-in person posted the input, false when a system supplied it. */
  readonly inputEnteredByPerson: boolean
  /** Exact addresses this run's own searches returned before private data was read. */
  readonly searchResultUrls: Set<string>
}

export function createRunWebAccess(options: { inputEnteredByPerson: boolean }): RunWebAccess {
  return {
    privateDataRead: false,
    inputEnteredByPerson: options.inputEnteredByPerson,
    searchResultUrls: new Set<string>(),
  }
}

/**
 * Only an input a signed-in person posted to the run API counts as entered by
 * that person. The page that posts it chooses the fields, so it sends only what
 * may reach the web. Workflows, API callers, chat history, evals and re-runs may
 * pass records nobody looked at.
 */
export function isInputEnteredByPerson(ctx: Pick<AgentRunCtx, 'entryPoint' | 'invoker'>): boolean {
  return ctx.entryPoint === 'run_api' && ctx.invoker?.kind === 'user'
}

export function markPrivateDataRead(access: RunWebAccess): void {
  access.privateDataRead = true
}

/** Marks the run as soon as the model calls any tool that may read private data. */
export function trackToolCalls(access: RunWebAccess, toolNames: Iterable<string>): void {
  for (const toolName of toolNames) {
    if (classifyToolDataFlow(toolName) === 'private_read') {
      markPrivateDataRead(access)
      return
    }
  }
}

function readToolNames(entries: unknown, accepts: (entry: Record<string, unknown>) => boolean): string[] {
  if (!Array.isArray(entries)) return []
  return entries.flatMap((entry: unknown) => {
    if (typeof entry !== 'object' || entry === null) return []
    const candidate = entry as Record<string, unknown>
    if (!accepts(candidate)) return []
    return [typeof candidate.toolName === 'string' ? candidate.toolName : '']
  })
}

/** Tool names of the calls in one model answer, before any of them runs. */
export function toolNamesOfModelCall(event: { content: ReadonlyArray<unknown> }): string[] {
  return readToolNames(event.content, (part) => part.type === 'tool-call')
}

/** Tool names of the calls one finished step made. */
export function toolNamesOfStep(event: unknown): string[] {
  const toolCalls = typeof event === 'object' && event !== null ? (event as { toolCalls?: unknown }).toolCalls : null
  return readToolNames(toolCalls, () => true)
}
