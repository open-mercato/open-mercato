/** @jest-environment node */
import { z } from 'zod'
import type { AwilixContainer } from 'awilix'
import type { AgentRegistryEntry } from '../lib/sdk/defineAgent'
import type { AgentRunCtx } from '../lib/runtime/persistence'
import type { AgentRunnerStartCtx, AgentRunnerStartResult } from '../lib/runtime/runnerRegistry'

const registeredEntries = new Map<string, AgentRegistryEntry>()
const nativeRun = jest.fn(async () => ({ kind: 'research', data: { via: 'native' } }))
const settleExternalRunOutput = jest.fn()
const commands: Array<{ id: string; input: Record<string, unknown> }> = []

jest.mock('../lib/sdk/defineAgent', () => ({
  ensureAgentsLoaded: jest.fn(async () => undefined),
  getAgentEntry: (id: string) => registeredEntries.get(id),
}))
jest.mock('../lib/runtime/nativeAgentRunner', () => ({
  NativeAgentRunner: jest.fn().mockImplementation(() => ({ run: nativeRun })),
  DEFAULT_CONTEXT_TOKEN_BUDGET: 0,
}))
jest.mock('../lib/access/agentInvokeAccess', () => ({
  enforceAgentInvocable: jest.fn(async () => undefined),
}))
jest.mock('../lib/identity/resolveRunAsForAgent', () => ({
  resolveRunAsForAgent: jest.fn(async () => null),
}))
jest.mock('../lib/runtime/admission', () => ({
  acquireAgentRunSlot: jest.fn(async () => () => undefined),
}))
jest.mock('../lib/trace/definitionHash', () => ({
  resolveAgentDefinitionHash: () => null,
  resolveRunAgentVersion: () => null,
}))
jest.mock('../lib/runtime/agentExternalRunService', () => ({
  ...jest.requireActual('../lib/runtime/agentExternalRunService'),
  settleExternalRunOutput: (...args: unknown[]) => settleExternalRunOutput(...args),
}))

import { AgentRuntimeService } from '../lib/runtime/agentRuntime'
import {
  AgentCallSettingsUnsupportedError,
  ExternalRunnerUnavailableError,
  ExternalRuntimeNotDeferrableError,
} from '../lib/runtime/errors'
import { registerAgentRuntimeRunner, getAgentRuntimeRunner } from '../lib/runtime/runnerRegistry'
import { createModelReplaySession } from '../lib/eval/modelReplay'

const RUN_ID = '77777777-7777-4777-8777-777777777777'

function entry(id: string, overrides: Partial<AgentRegistryEntry> = {}): AgentRegistryEntry {
  return {
    id,
    moduleId: 'test',
    resultKind: 'research',
    schema: z.unknown(),
    tools: [],
    skills: [],
    subAgents: [],
    label: id,
    description: id,
    instructions: '',
    runtime: 'external',
    externalRunner: 'fake',
    ...overrides,
  }
}

const ctx: AgentRunCtx = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  organizationId: '22222222-2222-4222-8222-222222222222',
  userId: 'user-1',
}

const commandBus = {
  execute: jest.fn(async (id: string, { input }: { input: Record<string, unknown> }) => {
    commands.push({ id, input })
    if (id === 'agent_orchestrator.runs.create') return { result: { runId: RUN_ID } }
    if (id === 'agent_orchestrator.runs.wait_external') return { result: { runId: RUN_ID, waiting: true } }
    return { result: { runId: RUN_ID } }
  }),
}

function service() {
  return new AgentRuntimeService({
    container: { resolve: () => ({ fork: () => ({}) }) } as unknown as AwilixContainer,
    commandBus: commandBus as never,
  })
}

const start = jest.fn<Promise<AgentRunnerStartResult>, [AgentRegistryEntry, unknown, AgentRunnerStartCtx]>()
let unregister: (() => void) | null = null

beforeEach(() => {
  jest.clearAllMocks()
  commands.length = 0
  registeredEntries.clear()
  registeredEntries.set('test.voice', entry('test.voice'))
  registeredEntries.set('test.orphan', entry('test.orphan', { externalRunner: 'missing' }))
  registeredEntries.set('test.native', entry('test.native', { runtime: 'native', externalRunner: undefined }))
  start.mockReset()
  unregister = registerAgentRuntimeRunner({ key: 'fake', start })
})

afterEach(() => unregister?.())

describe('runner registry', () => {
  it('refuses a second runner for a live key and unregisters only its own runner', () => {
    expect(() => registerAgentRuntimeRunner({ key: 'fake', start: jest.fn() })).toThrow('already registered')
    unregister?.()
    expect(getAgentRuntimeRunner('fake')).toBeUndefined()
    const again = registerAgentRuntimeRunner({ key: 'fake', start })
    expect(getAgentRuntimeRunner('fake')?.start).toBe(start)
    again()
    unregister = null
  })

  it('rejects invalid runner keys', () => {
    expect(() => registerAgentRuntimeRunner({ key: 'Bad Key', start: jest.fn() })).toThrow('invalid external runner key')
  })
})

describe('agentRuntime.run — external runtime dispatch', () => {
  it('dispatches to the registered runner, parks the run in waiting_external and returns pending', async () => {
    const expiresAt = new Date('2026-12-14T12:00:00.000Z')
    start.mockResolvedValue({ kind: 'pending', externalRunId: 'conv-1', expiresAt })
    const persisted: string[] = []

    const result = await service().run('test.voice', { subject: 'x' }, { ...ctx, onRunPersisted: (id) => persisted.push(id) })

    expect(result).toEqual({ kind: 'pending', runId: RUN_ID, externalRunId: 'conv-1', expiresAt: expiresAt.toISOString() })
    expect(persisted).toEqual([RUN_ID])
    expect(start).toHaveBeenCalledWith(registeredEntries.get('test.voice'), { subject: 'x' }, expect.objectContaining({ runId: RUN_ID }))
    expect(nativeRun).not.toHaveBeenCalled()
    const created = commands.find((command) => command.id === 'agent_orchestrator.runs.create')
    expect(created?.input).toMatchObject({ runtime: 'external', agentId: 'test.voice', externalRunner: 'fake' })
    const provisional = (created?.input.externalExpiresAt as Date).getTime() - Date.now()
    expect(provisional).toBeGreaterThan(50 * 60_000)
    expect(provisional).toBeLessThanOrEqual(60 * 60_000)
    const waiting = commands.find((command) => command.id === 'agent_orchestrator.runs.wait_external')
    expect(waiting?.input).toMatchObject({
      runId: RUN_ID,
      externalRunId: 'conv-1',
      externalRunner: 'fake',
      expiresAt,
      state: { kind: 'pending', external: { userId: 'user-1' } },
    })
    expect(waiting?.input).not.toHaveProperty('state.expiresAt')
    expect(waiting?.input).not.toHaveProperty('state.external.runner')
  })

  it('settles a synchronous runner result through the shared settlement tail', async () => {
    start.mockResolvedValue({ kind: 'completed', result: { kind: 'research', data: { outcome: 'done' } } })
    settleExternalRunOutput.mockResolvedValue({ status: 'ok', result: { kind: 'research', data: { outcome: 'done' } }, guardResults: [] })

    await expect(service().run('test.voice', {}, ctx)).resolves.toEqual({ kind: 'research', data: { outcome: 'done' } })
    expect(settleExternalRunOutput).toHaveBeenCalledTimes(1)
  })

  it('settles the synchronous result with no claim token and refuses when another process settled the run', async () => {
    start.mockResolvedValue({ kind: 'completed', result: { kind: 'research', data: { outcome: 'done' } } })
    settleExternalRunOutput.mockResolvedValue({ status: 'superseded' })

    await expect(service().run('test.voice', {}, ctx)).rejects.toMatchObject({ code: 'external_run_superseded' })
    expect(settleExternalRunOutput).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ id: RUN_ID }),
      expect.anything(),
      expect.anything(),
      { kind: 'research', data: { outcome: 'done' } },
    )
  })

  it('fails the run and rethrows when the runner cannot start', async () => {
    start.mockRejectedValue(new Error('provider down'))
    await expect(service().run('test.voice', {}, ctx)).rejects.toThrow('provider down')
    expect(commands.find((command) => command.id === 'agent_orchestrator.runs.fail')?.input).toMatchObject({
      runId: RUN_ID,
      errorMessage: 'external_runner_start_failed',
    })
  })

  it('cancels the call it started when the run can no longer be parked (cancelled during start)', async () => {
    const cancel = jest.fn(async () => undefined)
    unregister?.()
    unregister = registerAgentRuntimeRunner({ key: 'fake', start, cancel })
    start.mockResolvedValue({ kind: 'pending', externalRunId: 'conv-2', expiresAt: new Date('2026-12-14T12:00:00.000Z') })
    commandBus.execute.mockImplementationOnce(async (id, { input }) => {
      commands.push({ id, input })
      return { result: { runId: RUN_ID } }
    })
    commandBus.execute.mockImplementationOnce(async (id, { input }) => {
      commands.push({ id, input })
      return { result: { runId: RUN_ID, waiting: false } }
    })

    await expect(service().run('test.voice', {}, ctx)).rejects.toMatchObject({ code: 'external_run_not_parked' })
    expect(commands.map((command) => command.id)).toEqual(['agent_orchestrator.runs.create', 'agent_orchestrator.runs.wait_external'])
    expect(cancel).toHaveBeenCalledWith(
      expect.objectContaining({ runId: RUN_ID, externalRunner: 'fake', externalRunId: 'conv-2' }),
      'external_run_not_parked',
    )
  })

  it('cancels the call it started when parking the run fails', async () => {
    const cancel = jest.fn(async () => undefined)
    unregister?.()
    unregister = registerAgentRuntimeRunner({ key: 'fake', start, cancel })
    start.mockResolvedValue({ kind: 'pending', externalRunId: 'conv-3', expiresAt: new Date('2026-12-14T12:00:00.000Z') })
    commandBus.execute.mockImplementationOnce(async (id, { input }) => {
      commands.push({ id, input })
      return { result: { runId: RUN_ID } }
    })
    commandBus.execute.mockImplementationOnce(async (id, { input }) => {
      commands.push({ id, input })
      throw new Error('connection lost')
    })

    await expect(service().run('test.voice', {}, ctx)).rejects.toThrow('connection lost')
    expect(cancel).toHaveBeenCalledWith(
      expect.objectContaining({ runId: RUN_ID, externalRunner: 'fake', externalRunId: 'conv-3' }),
      'external_run_not_parked',
    )
  })

  it('fails the run on an invalid pending result', async () => {
    start.mockResolvedValue({ kind: 'pending', externalRunId: '', expiresAt: new Date() })
    await expect(service().run('test.voice', {}, ctx)).rejects.toThrow('external_runner_invalid_result')
  })

  it('fails at invocation with external_runner_unavailable when no runner is registered', async () => {
    await expect(service().run('test.orphan', {}, ctx)).rejects.toBeInstanceOf(ExternalRunnerUnavailableError)
    expect(commands).toEqual([])
  })

  it('refuses a workflow caller that cannot wait, before the runner starts', async () => {
    await expect(
      service().run('test.voice', {}, { ...ctx, workflowInstanceId: 'wf-1', stepId: 'step', invocationId: 'attempt' }),
    ).rejects.toBeInstanceOf(ExternalRuntimeNotDeferrableError)
    expect(start).not.toHaveBeenCalled()
    expect(commands).toEqual([])
  })

  it('accepts a deferrable workflow caller', async () => {
    start.mockResolvedValue({ kind: 'pending', externalRunId: 'conv-1', expiresAt: new Date('2026-12-14T12:00:00.000Z') })
    await expect(
      service().run('test.voice', {}, { ...ctx, workflowInstanceId: 'wf-1', stepId: 'step', invocationId: 'attempt', deferrable: true }),
    ).resolves.toMatchObject({ kind: 'pending' })
  })

  it('refuses nested delegation, per-call model settings and eval replays', async () => {
    await expect(service().run('test.voice', {}, { ...ctx, parentRunId: 'parent' })).rejects.toBeInstanceOf(
      ExternalRuntimeNotDeferrableError,
    )
    await expect(service().run('test.voice', {}, { ...ctx, callSettings: { temperature: 0 } })).rejects.toBeInstanceOf(
      AgentCallSettingsUnsupportedError,
    )
    await expect(service().run('test.voice', {}, { ...ctx, source: 'eval' })).rejects.toMatchObject({
      code: 'model_replay_unsupported_runtime',
    })
    const session = createModelReplaySession('replay')
    await expect(session.run(() => service().run('test.voice', {}, ctx))).rejects.toMatchObject({
      code: 'model_replay_unsupported_runtime',
    })
    expect(start).not.toHaveBeenCalled()
  })

  it('keeps native agents on the native runner', async () => {
    await expect(service().run('test.native', {}, ctx)).resolves.toEqual({ kind: 'research', data: { via: 'native' } })
    expect(start).not.toHaveBeenCalled()
  })

  it('dispatches runtime "external" agents with resultKind "artifact" without tripping native artifact guards', async () => {
    registeredEntries.set('test.external_artifact', entry('test.external_artifact', { resultKind: 'artifact' }))
    const expiresAt = new Date('2026-12-25T12:00:00.000Z')
    start.mockResolvedValue({ kind: 'pending', externalRunId: 'ext-artifact-1', expiresAt })

    const result = await service().run('test.external_artifact', { topic: 'quarterly' }, ctx)
    expect(result).toMatchObject({ kind: 'pending', runId: RUN_ID, externalRunId: 'ext-artifact-1' })
    expect(start).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'test.external_artifact', runtime: 'external', resultKind: 'artifact' }),
      { topic: 'quarterly' },
      expect.objectContaining({ runId: RUN_ID }),
    )
    expect(nativeRun).not.toHaveBeenCalled()
  })
})
