/** @jest-environment node */
import { z } from 'zod'
import type { AwilixContainer } from 'awilix'
import type { CommandBus } from '@open-mercato/shared/lib/commands'
import type { AgentRegistryEntry } from '../lib/sdk/defineAgent'
import type { AgentRunCtx } from '../lib/runtime/persistence'

const runAiAgentObjectMock = jest.fn()

jest.mock('@open-mercato/ai-assistant/modules/ai_assistant/lib/agent-runtime', () => ({
  runAiAgentObject: (...args: unknown[]) => runAiAgentObjectMock(...args),
}))

jest.mock('../lib/identity/resolveEffectiveToolAcl', () => ({
  resolveEffectiveToolAcl: jest.fn(async () => ({ features: [], isSuperAdmin: false })),
}))

jest.mock('../lib/trace/capturePolicy', () => ({
  resolveRunCapture: jest.fn(async () => ({ level: 'off', redactPii: true })),
}))

jest.mock('../lib/runtime/nativeTraceCapture', () => ({
  ...jest.requireActual('../lib/runtime/nativeTraceCapture'),
  isNativeTraceCaptureEnabled: () => false,
}))

import { NativeAgentRunner } from '../lib/runtime/nativeAgentRunner'
import { ExternalAgentRunDispatcher } from '../lib/runtime/externalAgentRunner'
import { registerAgentRuntimeRunner } from '../lib/runtime/runnerRegistry'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const ATT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const RUN_ID = '77777777-7777-4777-8777-777777777777'

const baseCtx: AgentRunCtx = {
  tenantId: TENANT_ID,
  organizationId: ORG_ID,
  userId: '33333333-3333-4333-8333-333333333333',
}

function makeNativeEntry(): AgentRegistryEntry {
  return {
    id: 'test.char_native',
    moduleId: 'test',
    resultKind: 'research',
    schema: z.object({ kind: z.literal('research'), data: z.object({ ok: z.boolean() }) }),
    tools: [],
    skills: [],
    subAgents: [],
    label: 'Char Native',
    description: 'Char Native',
    instructions: 'Test',
    runtime: 'native',
  }
}

function makeExternalEntry(): AgentRegistryEntry {
  return {
    id: 'test.char_external',
    moduleId: 'test',
    resultKind: 'research',
    schema: z.object({ kind: z.literal('research'), data: z.object({ ok: z.boolean() }) }),
    tools: [],
    skills: [],
    subAgents: [],
    label: 'Char External',
    description: 'Char External',
    instructions: 'Test',
    runtime: 'external',
    externalRunner: 'char_stub',
  }
}

describe('__files envelope handling (characterization)', () => {
  beforeEach(() => {
    runAiAgentObjectMock.mockReset()
  })

  it('NativeAgentRunner currently strips and drops __files without failing', async () => {
    runAiAgentObjectMock.mockResolvedValue({
      mode: 'generate',
      object: { kind: 'research', data: { ok: true } },
      finishReason: 'stop',
      usage: { inputTokens: 1, outputTokens: 1 },
    })

    const createdInputs: unknown[] = []
    const commandBus = {
      execute: jest.fn(async (id: string, args: { input: Record<string, unknown> }) => {
        if (id === 'agent_orchestrator.runs.create') {
          createdInputs.push(args.input.input)
          return { result: { runId: RUN_ID } }
        }
        return { result: { runId: RUN_ID } }
      }),
    } as unknown as CommandBus

    const container = {
      resolve: jest.fn(() => ({
        fork: () => ({
          find: async () => [],
          findOne: async () => null,
          create: (_entity: unknown, data: Record<string, unknown>) => ({ ...data }),
          persist: () => undefined,
          flush: async () => undefined,
        }),
      })),
    } as unknown as AwilixContainer

    const runner = new NativeAgentRunner({ container, commandBus })
    const result = await runner.run(
      'test.char_native',
      makeNativeEntry(),
      { prompt: 'hi', __files: { attachments: [{ attachmentId: ATT_ID }] } },
      baseCtx,
    )

    expect(result).toEqual({ kind: 'research', data: { ok: true } })
    expect(createdInputs).toEqual([{ prompt: 'hi' }])
    expect(runAiAgentObjectMock).toHaveBeenCalledTimes(1)
  })

  it('ExternalAgentRunDispatcher currently strips and drops __files silently before runner.start', async () => {
    const startMock = jest.fn(async () => ({
      kind: 'pending' as const,
      externalRunId: 'ext-1',
      expiresAt: new Date(Date.now() + 60_000),
    }))
    const unregister = registerAgentRuntimeRunner({ key: 'char_stub', start: startMock })
    try {
      const commandBus = {
        execute: jest.fn(async (id: string) => {
          if (id === 'agent_orchestrator.runs.create') return { result: { runId: RUN_ID } }
          if (id === 'agent_orchestrator.runs.wait_external') return { result: { runId: RUN_ID, waiting: true } }
          return { result: { runId: RUN_ID } }
        }),
      } as unknown as CommandBus
      const container = {
        resolve: jest.fn(() => ({ fork: () => ({}) })),
      } as unknown as AwilixContainer

      const dispatcher = new ExternalAgentRunDispatcher({ container, commandBus })
      await dispatcher.run(
        makeExternalEntry(),
        { prompt: 'hi', __files: { attachments: [{ attachmentId: ATT_ID }] } },
        baseCtx,
      )

      expect(startMock).toHaveBeenCalledWith(
        expect.anything(),
        { prompt: 'hi' },
        expect.objectContaining({ runId: RUN_ID }),
      )
    } finally {
      unregister()
    }
  })
})
