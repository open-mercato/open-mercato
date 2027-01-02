import { withRunContext } from '../../runtime/runContext'
import { createRunWebAccess, type RunWebAccess } from '../../runtime/runWebAccess'

/** Runs `fn` the way a tool handler runs inside an agent run a person just started. */
export function withinAgentRun<T>(
  fn: () => Promise<T>,
  options: { runId?: string; webAccess?: RunWebAccess } = {},
): Promise<T> {
  return withRunContext(
    options.runId ?? 'run-1',
    fn,
    undefined,
    { kind: 'user', userId: 'user-1' },
    undefined,
    'fixture.agent',
    undefined,
    options.webAccess ?? createRunWebAccess({ inputEnteredByPerson: true }),
  )
}
