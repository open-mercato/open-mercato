/** @jest-environment node */
import { z } from 'zod'
import type { AwilixContainer } from 'awilix'
import type { CommandBus } from '@open-mercato/shared/lib/commands'
import type { AgentRegistryEntry } from '../lib/sdk/defineAgent'
import type { AgentRunCtx } from '../lib/runtime/persistence'

const runAiAgentObjectMock = jest.fn()

jest.mock('@open-mercato/ai-assistant/modules/ai_assistant/lib/agent-runtime', () => ({
  runAiAgentObject: (...args: unknown[]) => runAiAgentObjectMock(...args),
  resolveAgentTargetModelMetadata: jest.fn(async () => ({
    providerId: 'anthropic',
    modelId: 'claude-sonnet-4-6',
    inputModalities: ['text', 'image', 'pdf'],
  })),
}))

jest.mock('../lib/identity/resolveEffectiveToolAcl', () => ({
  resolveEffectiveToolAcl: jest.fn(async () => ({ features: ['attachments.view'], isSuperAdmin: false })),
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
import { AgentAttachmentError } from '../lib/runtime/errors'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const ATT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const RUN_ID = '77777777-7777-4777-8777-777777777777'

const baseCtx: AgentRunCtx = {
  tenantId: TENANT_ID,
  organizationId: ORG_ID,
  userId: '33333333-3333-4333-8333-333333333333',
}

function makeNativeEntry(overrides: Partial<AgentRegistryEntry> = {}): AgentRegistryEntry {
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
    ...overrides,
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

describe('__files envelope handling (native & external runners)', () => {
  beforeEach(() => {
    runAiAgentObjectMock.mockReset()
  })

  it.each(['first_attempt', 'schema_invalid', 'no_output'])('NativeAgentRunner preserves authorized attachments through %s and strips __files from AgentRun.input', async (recovery) => {
    if (recovery === 'schema_invalid') {
      runAiAgentObjectMock.mockResolvedValueOnce({
        mode: 'generate',
        object: { kind: 'research', data: { ok: 'invalid' } },
      })
    } else if (recovery === 'no_output') {
      const error = new Error('[internal] No structured output')
      error.name = 'AI_NoOutputGeneratedError'
      runAiAgentObjectMock.mockRejectedValueOnce(error)
    }
    runAiAgentObjectMock.mockResolvedValue({
      mode: 'generate',
      object: { kind: 'research', data: { ok: true } },
      finishReason: 'stop',
      usage: { inputTokens: 5, outputTokens: 2 },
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

    const attachmentService = {
      describeManyAuthorized: jest.fn(async () => [
        {
          id: ATT_ID,
          fileName: 'brief.txt',
          mimeType: 'text/plain',
          fileSize: 11,
          partitionCode: 'privateAttachments',
          entityId: 'customers:person',
          recordId: 'rec-1',
        },
      ]),
      readAuthorized: jest.fn(async () => ({
        id: ATT_ID,
        fileName: 'brief.txt',
        mimeType: 'text/plain',
        fileSize: 11,
        partitionCode: 'privateAttachments',
        entityId: 'customers:person',
        recordId: 'rec-1',
        buffer: Buffer.from('hello world', 'utf8'),
      })),
    }

    const container = {
      resolve: jest.fn((name: string) => {
        if (name === 'attachmentService') return attachmentService
        return {
          fork: () => ({
            find: async () => [],
            findOne: async () => null,
            create: (_entity: unknown, data: Record<string, unknown>) => ({ ...data }),
            persist: () => undefined,
            flush: async () => undefined,
          }),
        }
      }),
    } as unknown as AwilixContainer

    const runner = new NativeAgentRunner({ container, commandBus })
    const result = await runner.run(
      'test.char_native',
      makeNativeEntry({ acceptedMediaTypes: ['file'] }),
      { prompt: 'hi', __files: { attachments: [{ attachmentId: ATT_ID }] } },
      baseCtx,
    )

    expect(result).toEqual({ kind: 'research', data: { ok: true } })
    expect(createdInputs).toEqual([{ prompt: 'hi' }])
    const expectedParts = [
      expect.objectContaining({
        kind: 'text',
        attachmentId: ATT_ID,
        fileName: 'brief.txt',
        mediaType: 'text/plain',
        textContent: 'hello world',
      }),
    ]
    expect(runAiAgentObjectMock).toHaveBeenCalledTimes(recovery === 'first_attempt' ? 1 : 2)
    for (const [call] of runAiAgentObjectMock.mock.calls) {
      expect(call.preResolvedAttachments).toEqual(expectedParts)
    }
    if (recovery !== 'first_attempt') {
      expect(runAiAgentObjectMock.mock.calls[1][0].enableTools).toBe(false)
      expect(runAiAgentObjectMock.mock.calls[1][0].preResolvedAttachments).toBe(
        runAiAgentObjectMock.mock.calls[0][0].preResolvedAttachments,
      )
    }
    expect(attachmentService.readAuthorized).toHaveBeenCalledTimes(1)
  })

  it('NativeAgentRunner rejects non-opt-in agents, malformed __files, and ocrText:true pre-createRun', async () => {
    const commandBus = { execute: jest.fn() } as unknown as CommandBus
    const container = { resolve: jest.fn() } as unknown as AwilixContainer
    const runner = new NativeAgentRunner({ container, commandBus })

    await expect(
      runner.run(
        'test.char_native',
        makeNativeEntry(),
        { prompt: 'hi', __files: { attachments: [{ attachmentId: ATT_ID }] } },
        baseCtx,
      ),
    ).rejects.toMatchObject({ code: 'agent_attachment_not_accepted', httpStatus: 422 })

    await expect(
      runner.run(
        'test.char_native',
        makeNativeEntry({ acceptedMediaTypes: ['file'] }),
        { prompt: 'hi', __files: { attachments: [{ attachmentId: ATT_ID, ocrText: true }] } },
        baseCtx,
      ),
    ).rejects.toMatchObject({ code: 'agent_attachment_envelope_invalid', httpStatus: 422 })

    await expect(
      runner.run(
        'test.char_native',
        makeNativeEntry({ acceptedMediaTypes: ['file'] }),
        { prompt: 'hi', __files: { attachments: [{ attachmentId: ATT_ID }, { attachmentId: ATT_ID }] } },
        baseCtx,
      ),
    ).rejects.toMatchObject({ code: 'agent_attachment_envelope_invalid', httpStatus: 422 })

    expect(commandBus.execute).not.toHaveBeenCalled()
    expect(runAiAgentObjectMock).not.toHaveBeenCalled()
  })

  it('ExternalAgentRunDispatcher rejects non-empty or malformed __files fail-closed pre-createRun', async () => {
    const startMock = jest.fn()
    const unregister = registerAgentRuntimeRunner({ key: 'char_stub', start: startMock })
    try {
      const commandBus = { execute: jest.fn() } as unknown as CommandBus
      const container = { resolve: jest.fn(() => ({ fork: () => ({}) })) } as unknown as AwilixContainer

      const dispatcher = new ExternalAgentRunDispatcher({ container, commandBus })

      await expect(
        dispatcher.run(
          makeExternalEntry(),
          { prompt: 'hi', __files: { attachments: [{ attachmentId: ATT_ID }] } },
          baseCtx,
        ),
      ).rejects.toBeInstanceOf(AgentAttachmentError)

      await expect(
        dispatcher.run(
          makeExternalEntry(),
          { prompt: 'hi', __files: { attachments: [{ attachmentId: ATT_ID }] } },
          baseCtx,
        ),
      ).rejects.toMatchObject({ code: 'agent_attachment_not_accepted', httpStatus: 422 })

      await expect(
        dispatcher.run(
          makeExternalEntry(),
          { prompt: 'hi', __files: { invalidKey: true } },
          baseCtx,
        ),
      ).rejects.toMatchObject({ code: 'agent_attachment_envelope_invalid', httpStatus: 422 })

      expect(commandBus.execute).not.toHaveBeenCalled()
      expect(startMock).not.toHaveBeenCalled()
    } finally {
      unregister()
    }
  })
})
