import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import {
  OPTIMISTIC_LOCK_CONFLICT_CODE,
  OPTIMISTIC_LOCK_HEADER_NAME,
} from '@open-mercato/shared/lib/crud/optimistic-lock-headers'

const registerCommand = jest.fn()

jest.mock('@open-mercato/shared/lib/commands', () => ({
  registerCommand,
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn().mockResolvedValue({
    translate: (key: string, fallback?: string) => `t:${key}:${fallback ?? ''}`,
  }),
}))

type ScheduleCommand = {
  execute: (input: Record<string, unknown>, ctx: unknown) => Promise<unknown>
}

function loadCommand(id: string): ScheduleCommand {
  let command: ScheduleCommand | undefined
  jest.isolateModules(() => {
    require('../jobs')
    command = registerCommand.mock.calls.find(([cmd]) => cmd.id === id)?.[0]
  })
  if (!command) throw new Error(`[internal] command ${id} not registered`)
  return command
}

function makeMissingScheduleContext() {
  const em = {
    fork: jest.fn().mockReturnThis(),
    findOne: jest.fn().mockResolvedValue(null),
    flush: jest.fn().mockResolvedValue(undefined),
  }
  const ctx = {
    auth: { isSuperAdmin: false, tenantId: 'tenant-a', orgId: 'org-a', roles: ['admin'] },
    container: { resolve: jest.fn(() => em) },
  }
  return { em, ctx }
}

describe('scheduler.jobs on a missing or already deleted schedule (issue #14311)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    jest.resetModules()
  })

  it.each([
    ['scheduler.jobs.update', { id: '6f1c1f9e-4d8b-4b7e-9a51-0c3b9f2b7e11', name: 'renamed' }],
    ['scheduler.jobs.delete', { id: '6f1c1f9e-4d8b-4b7e-9a51-0c3b9f2b7e11' }],
  ])('%s answers 404 with a translated error and writes nothing', async (commandId, input) => {
    const command = loadCommand(commandId)
    const { em, ctx } = makeMissingScheduleContext()

    const failure = await command.execute(input, ctx).catch((error: unknown) => error)

    expect(isCrudHttpError(failure)).toBe(true)
    expect(failure).toMatchObject({
      status: 404,
      body: { error: 't:scheduler.error.not_found:Schedule not found' },
    })
    expect(em.findOne).toHaveBeenCalledWith(expect.anything(), { id: input.id, deletedAt: null })
    expect(em.flush).not.toHaveBeenCalled()
  })

  it.each([
    ['scheduler.jobs.update', { id: '6f1c1f9e-4d8b-4b7e-9a51-0c3b9f2b7e11', name: 'renamed' }],
    ['scheduler.jobs.delete', { id: '6f1c1f9e-4d8b-4b7e-9a51-0c3b9f2b7e11' }],
  ])('%s keeps answering 409 when the request carries an expected version', async (commandId, input) => {
    const command = loadCommand(commandId)
    const { em, ctx } = makeMissingScheduleContext()
    const request = new Request('http://localhost/api/scheduler/jobs', {
      headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: '2026-12-01T00:00:00.000Z' },
    })

    const failure = await command.execute(input, { ...ctx, request }).catch((error: unknown) => error)

    expect(failure).toMatchObject({ status: 409, body: { code: OPTIMISTIC_LOCK_CONFLICT_CODE } })
    expect(em.flush).not.toHaveBeenCalled()
  })
})
