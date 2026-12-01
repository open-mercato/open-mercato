import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { bindRequestScopeContainer, getRequestScopeContainer, runInOwnedRequestScope } from '@open-mercato/shared/lib/di/request-scope'
import {
  isDatabaseRuntimeEnabled,
  resolveCurrentDatabaseExecutionContext,
  runWithFreshDatabaseExecutionContext,
} from '@open-mercato/shared/lib/db/runtime'
import { scheduleBackgroundWorkflow } from '../background-execution'
import { executeWorkflow } from '../workflow-executor'

jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: jest.fn() }))
jest.mock('@open-mercato/shared/lib/db/runtime', () => ({
  isDatabaseRuntimeEnabled: jest.fn(() => true),
  resolveCurrentDatabaseExecutionContext: jest.fn(),
  runWithFreshDatabaseExecutionContext: jest.fn(),
}))
jest.mock('../workflow-executor', () => ({ executeWorkflow: jest.fn() }))

const tenantId = '22222222-2222-4222-8222-222222222222'
const context = { kind: 'tenant', tenantId, source: 'worker' } as const

beforeEach(() => {
  jest.clearAllMocks()
  jest.mocked(isDatabaseRuntimeEnabled).mockReturnValue(true)
  jest.mocked(resolveCurrentDatabaseExecutionContext).mockResolvedValue(context)
})

it('creates and disposes the workflow container in a fresh scope after the caller completes', async () => {
  let finish!: () => void
  const completed = new Promise<void>((resolve) => { finish = resolve })
  const em = {}
  const dispose = jest.fn().mockResolvedValue(undefined)
  const container = {
    resolve: jest.fn(() => em),
    dispose,
  }
  jest.mocked(createRequestContainer).mockImplementation(async () => {
    expect(getRequestScopeContainer()).toBeNull()
    bindRequestScopeContainer(container as unknown as Awaited<ReturnType<typeof createRequestContainer>>)
    return container as unknown as Awaited<ReturnType<typeof createRequestContainer>>
  })
  jest.mocked(runWithFreshDatabaseExecutionContext).mockImplementation((_context, run) => {
    const completedRun = run()
    void Promise.resolve(completedRun).then(finish, finish)
    return completedRun
  })

  await runInOwnedRequestScope(async () => {
    bindRequestScopeContainer({ resolve: <Result>() => ({} as Result) })
    await scheduleBackgroundWorkflow('instance-1', tenantId)
  })
  expect(createRequestContainer).not.toHaveBeenCalled()
  jest.mocked(resolveCurrentDatabaseExecutionContext).mockRejectedValue(new Error('[internal] Caller invocation expired'))
  await completed

  expect(runWithFreshDatabaseExecutionContext).toHaveBeenCalledWith(context, expect.any(Function))
  expect(createRequestContainer).toHaveBeenCalledTimes(1)
  expect(executeWorkflow).toHaveBeenCalledWith(em, container, 'instance-1', undefined)
  expect(dispose).toHaveBeenCalledTimes(1)
})

it('does not schedule execution when the workflow tenant differs from the caller', async () => {
  await expect(scheduleBackgroundWorkflow('instance-2', '33333333-3333-4333-8333-333333333333'))
    .rejects.toThrow('Background workflow requires its active tenant context')
  expect(runWithFreshDatabaseExecutionContext).not.toHaveBeenCalled()
})
