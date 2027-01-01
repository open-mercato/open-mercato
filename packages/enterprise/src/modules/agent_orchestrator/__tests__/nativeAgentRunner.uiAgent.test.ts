/** @jest-environment node */
import { z } from 'zod'
import { createContainer, asValue } from 'awilix'
import { getAgent } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/agent-registry'
import * as aiRuntime from '@open-mercato/ai-assistant/modules/ai_assistant/lib/agent-runtime'
import * as actionVocabMod from '../lib/runtime/actionVocabulary'
import { NativeAgentRunner } from '../lib/runtime/nativeAgentRunner'
import { AgentRuntimeService } from '../lib/runtime/agentRuntime'
import { AgentOutputInvalidError } from '../lib/runtime/errors'
import { AGENT_REGISTRY_DI_KEY, type AgentRegistryService } from '../lib/sdk/agentRegistry'
import type { AgentRegistryEntry } from '../lib/sdk/defineAgent'
import { enqueueSampledLiveJudge } from '../lib/eval/enqueueLiveJudge'
import { resolveActiveAgentRunContext } from '../lib/runtime/activeAgent'
import { withRunContext } from '../lib/runtime/runContext'
import { disposeProposalCommand } from '../commands/dispose'
import * as findMod from '@open-mercato/shared/lib/encryption/find'
import * as eventsMod from '../events'

jest.mock('@open-mercato/ai-assistant/modules/ai_assistant/lib/agent-runtime', () => ({
  runAiAgentObject: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(),
  findOneWithDecryption: jest.fn(),
}))

jest.mock('../events', () => ({
  ...jest.requireActual('../events'),
  emitAgentOrchestratorEvent: jest.fn(async () => undefined),
}))

const runAiAgentObjectMock = aiRuntime.runAiAgentObject as jest.Mock
const findOneWithDecryptionMock = findMod.findOneWithDecryption as jest.Mock

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const USER_ID = '33333333-3333-4333-8333-333333333333'
const RUN_ID = '44444444-4444-4444-8444-444444444444'

function makeUiProposalEntry(overrides: Partial<AgentRegistryEntry> = {}): AgentRegistryEntry {
  return {
    id: overrides.id ?? 'custom.order_proposer',
    moduleId: 'agent_orchestrator',
    resultKind: 'proposal',
    agentType: 'action',
    allowedActions: overrides.allowedActions !== undefined ? overrides.allowedActions : ['sales.orders.update_status'],
    schema: z.object({
      kind: z.literal('proposal'),
      proposal: z.object({
        options: z.array(
          z.object({
            id: z.string(),
            label: z.string(),
            confidence: z.number().optional(),
            actions: z.array(
              z.object({
                type: z.string(),
                payload: z.record(z.string(), z.unknown()),
              }),
            ),
          }),
        ),
      }),
    }),
    tools: ['customers.list_people'],
    skills: ['sales.order_context'],
    effectiveTools: ['customers.list_people', 'sales.get_order'],
    subAgents: [],
    label: 'Order Proposer',
    description: 'Proposes status updates',
    instructions: 'Authored instructions.',
    effectiveInstructions: 'Authored instructions.\n\n## Skill: Order Context\nCheck currency.',
    definitionHash: 'sha256:abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789',
    runtime: 'native',
    definitionSource: 'ui',
    requiredFeatures: ['agent_orchestrator.agents.run'],
    ...overrides,
  }
}

function makeHarness() {
  const executedCommands: Array<{ id: string; input: Record<string, unknown> }> = []
  const commandBus = {
    execute: jest.fn(async (id: string, { input }: { input: Record<string, unknown> }) => {
      executedCommands.push({ id, input })
      if (id === 'agent_orchestrator.runs.create') {
        return { result: { runId: RUN_ID } }
      }
      if (id === 'agent_orchestrator.proposals.create') {
        return { result: { proposalId: '55555555-5555-4555-8555-555555555555' } }
      }
      return { result: { runId: RUN_ID, applied: true } }
    }),
  }

  const fakeEm = {
    fork: () => fakeEm,
    find: jest.fn(async () => []),
    findOne: jest.fn(async () => null),
    create: jest.fn((_e: unknown, data: unknown) => data),
    persist: jest.fn(),
    flush: jest.fn(async () => undefined),
    getEventManager: () => ({ getSubscribers: () => new Set(), registerSubscriber: jest.fn() }),
  }

  const container = createContainer()
  container.register({
    em: asValue(fakeEm),
    commandBus: asValue(commandBus),
    rbacService: asValue({
      loadAcl: jest.fn(async () => ({
        isSuperAdmin: true,
        features: ['*'],
        organizations: [ORG_ID],
      })),
      userHasAllFeatures: jest.fn(async () => true),
    }),
    guardrailService: asValue({
      checkInput: jest.fn(async () => ({ result: 'pass', checks: [] })),
      checkOutput: jest.fn(async () => ({ result: 'pass', checks: [] })),
    }),
  })

  return { container, commandBus, executedCommands, fakeEm }
}

describe('NativeAgentRunner UI-defined agents, live allowedActions enforcement, and draft isolation', () => {
  beforeEach(() => {
    runAiAgentObjectMock.mockReset()
    findOneWithDecryptionMock.mockReset()
    jest.restoreAllMocks()
  })

  it('narrates a run to its starter when a clientRunId asks for it, even with capture hooks composed', async () => {
    const { container, commandBus } = makeHarness()
    const entry = makeUiProposalEntry({ allowedActions: ['sales.orders.update_status'] })
    const emitMock = eventsMod.emitAgentOrchestratorEvent as unknown as jest.Mock
    emitMock.mockClear()
    jest.spyOn(actionVocabMod, 'loadActionVocabulary').mockResolvedValue({
      commandIds: new Set(['sales.orders.update_status']),
      activityTypeIds: new Set(),
      available: true,
    })
    runAiAgentObjectMock.mockImplementationOnce(async (args: {
      observe: { onModelCallStart: (event: unknown) => void; onModelCallEnd: (event: unknown) => void }
      loop: { onStepFinish: (event: unknown) => Promise<void> }
    }) => {
      const toolCall = { type: 'tool-call', toolCallId: 'call-1', toolName: 'sales__get_order', input: {} }
      args.observe.onModelCallStart({ callId: 'c1', stepNumber: 0 })
      args.observe.onModelCallEnd({ callId: 'c1', content: [toolCall], finishReason: 'tool-calls' })
      await args.loop.onStepFinish({ toolCalls: [toolCall], finishReason: 'tool-calls', usage: {} })
      return { mode: 'generate', object: { kind: 'proposal', proposal: { options: [] } }, finishReason: 'stop' }
    })

    const runner = new NativeAgentRunner({ container, commandBus: commandBus as never })
    await runner
      .run(entry.id, entry, {}, {
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        userId: USER_ID,
        progressClientRunId: 'client-1',
      })
      .catch(() => undefined)

    const frames = emitMock.mock.calls
      .filter(([eventId]) => eventId === 'agent_orchestrator.run.progress')
      .map(([, payload]) => payload)
    expect(frames.map((frame) => frame.stage).slice(0, 4)).toEqual([
      'started',
      'thinking',
      'tools_started',
      'tools_finished',
    ])
    expect(frames.every((frame) => frame.recipientUserId === USER_ID && frame.clientRunId === 'client-1')).toBe(true)
  })

  it('passes ephemeral agentDefinition (effectiveInstructions & effectiveTools) to runAiAgentObject without registering in global agentsById', async () => {
    const { container, commandBus, executedCommands } = makeHarness()
    const entry = makeUiProposalEntry()

    jest.spyOn(actionVocabMod, 'loadActionVocabulary').mockResolvedValue({
      commandIds: new Set(['sales.orders.update_status']),
      activityTypeIds: new Set(),
      available: true,
    })

    runAiAgentObjectMock.mockResolvedValueOnce({
      mode: 'generate',
      object: {
        kind: 'proposal',
        proposal: {
          options: [
            {
              id: 'opt-1',
              label: 'Confirm order',
              confidence: 0.9,
              actions: [{ type: 'sales.orders.update_status', payload: { orderId: 'ord-1' } }],
            },
          ],
        },
      },
      finishReason: 'stop',
      usage: { inputTokens: 100, outputTokens: 50 },
    })

    const runner = new NativeAgentRunner({ container, commandBus: commandBus as never })
    const result = await runner.run(entry.id, entry, { orderId: 'ord-1' }, {
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      userId: USER_ID,
    })

    expect(result.kind).toBe('proposal')
    expect(getAgent(entry.id)).toBeUndefined()

    const callArg = runAiAgentObjectMock.mock.calls[0]?.[0] as {
      agentId: string
      agentDefinition?: {
        id: string
        systemPrompt: string
        allowedTools: string[]
        readOnly?: boolean
        mutationPolicy?: string
      }
    }
    expect(callArg.agentId).toBe(entry.id)
    expect(callArg.agentDefinition).toBeDefined()
    expect(callArg.agentDefinition?.systemPrompt).toBe(entry.effectiveInstructions)
    expect(callArg.agentDefinition?.allowedTools).toEqual(['customers.list_people', 'sales.get_order'])
    expect(callArg.agentDefinition?.readOnly).toBe(true)
    expect(callArg.agentDefinition?.mutationPolicy).toBe('read-only')

    expect(executedCommands.some((c) => c.id === 'agent_orchestrator.runs.complete')).toBe(true)
    expect(executedCommands.some((c) => c.id === 'agent_orchestrator.proposals.create')).toBe(true)
  })

  it('rejects UI proposal actions outside allowedActions before completeRun or createProposal, while leaving static code agents untouched', async () => {
    const { container, commandBus, executedCommands } = makeHarness()
    const uiEntry = makeUiProposalEntry({ allowedActions: ['sales.orders.update_status'] })

    jest.spyOn(actionVocabMod, 'loadActionVocabulary').mockResolvedValue({
      commandIds: new Set(['sales.orders.update_status', 'customers.deals.update']),
      activityTypeIds: new Set(),
      available: true,
    })

    const disallowedPayload = {
      kind: 'proposal',
      proposal: {
        options: [
          {
            id: 'opt-1',
            label: 'Disallowed',
            actions: [{ type: 'customers.deals.update', payload: { dealId: 'd1' } }],
          },
        ],
      },
    }

    runAiAgentObjectMock.mockResolvedValueOnce({
      mode: 'generate',
      object: disallowedPayload,
      finishReason: 'stop',
    })

    const runner = new NativeAgentRunner({ container, commandBus: commandBus as never })
    await expect(
      runner.run(uiEntry.id, uiEntry, { dealId: 'd1' }, {
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        userId: USER_ID,
      }),
    ).rejects.toBeInstanceOf(AgentOutputInvalidError)

    expect(executedCommands.some((c) => c.id === 'agent_orchestrator.runs.complete')).toBe(false)
    expect(executedCommands.some((c) => c.id === 'agent_orchestrator.proposals.create')).toBe(false)
    expect(executedCommands.some((c) => c.id === 'agent_orchestrator.runs.fail')).toBe(true)

    // Static code agent with definitionSource: 'code' is NOT blocked by the UI-only live gate.
    const staticHarness = makeHarness()
    const staticEntry = makeUiProposalEntry({
      id: 'deals.static_proposer',
      definitionSource: 'code',
      allowedActions: ['sales.orders.update_status'],
    })
    runAiAgentObjectMock.mockResolvedValueOnce({
      mode: 'generate',
      object: disallowedPayload,
      finishReason: 'stop',
    })
    const staticRunner = new NativeAgentRunner({
      container: staticHarness.container,
      commandBus: staticHarness.commandBus as never,
    })
    const staticResult = await staticRunner.run(staticEntry.id, staticEntry, { dealId: 'd1' }, {
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      userId: USER_ID,
    })
    expect(staticResult.kind).toBe('proposal')
    expect(staticHarness.executedCommands.some((c) => c.id === 'agent_orchestrator.runs.complete')).toBe(true)
    expect(staticHarness.executedCommands.some((c) => c.id === 'agent_orchestrator.proposals.create')).toBe(true)
  })

  it('routes lifecycle=draft via agentRegistry.getDraft and stamps source=draft across AgentRun, AgentProposal, and activeAgent ALS', async () => {
    const { container, commandBus, executedCommands } = makeHarness()
    const draftEntry = makeUiProposalEntry({ id: 'custom.draft_agent', allowedActions: undefined })
    const getDraft = jest.fn(async () => draftEntry)
    const get = jest.fn(async () => undefined)
    const mockRegistry: AgentRegistryService = {
      get,
      getDraft,
      list: jest.fn(async () => []),
      invalidate: jest.fn(async () => undefined),
    }
    container.register(AGENT_REGISTRY_DI_KEY, asValue(mockRegistry))

    let observedActiveSource: string | undefined
    runAiAgentObjectMock.mockImplementationOnce(async () => {
      const active = await resolveActiveAgentRunContext(container, null)
      observedActiveSource = active?.source
      return {
        mode: 'generate',
        object: {
          kind: 'proposal',
          proposal: {
            options: [
              {
                id: 'opt-1',
                label: 'Draft option',
                actions: [{ type: 'sales.orders.update_status', payload: { orderId: 'o1' } }],
              },
            ],
          },
        },
        finishReason: 'stop',
      }
    })

    const runtimeService = new AgentRuntimeService({ container, commandBus: commandBus as never })
    await runtimeService.run('custom.draft_agent', { x: 1 }, {
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      userId: USER_ID,
      lifecycle: 'draft',
    })

    expect(getDraft).toHaveBeenCalledWith('custom.draft_agent', { tenantId: TENANT_ID, organizationId: ORG_ID })
    expect(get).not.toHaveBeenCalled()
    expect(observedActiveSource).toBe('draft')

    const runCreate = executedCommands.find((c) => c.id === 'agent_orchestrator.runs.create')
    const proposalCreate = executedCommands.find((c) => c.id === 'agent_orchestrator.proposals.create')
    expect(runCreate?.input.source).toBe('draft')
    expect(proposalCreate?.input.source).toBe('draft')
  })

  it('propagates draft source through activeAgent ALS, skips enqueueSampledLiveJudge on draft runs, and blocks draft proposal disposal', async () => {
    // 1. activeAgent ALS propagates 'draft'
    const active = await withRunContext(
      RUN_ID,
      () => resolveActiveAgentRunContext({} as never, null),
      'draft',
      undefined,
      undefined,
      'custom.draft_agent',
    )
    expect(active).toEqual({ agentId: 'custom.draft_agent', runId: RUN_ID, source: 'draft' })

    // 2. enqueueSampledLiveJudge skips 'draft' both via option and via DB read
    const emFindOne = jest.fn(async () => ({ id: RUN_ID, source: 'draft' }))
    const em = { findOne: emFindOne } as never
    expect(
      await enqueueSampledLiveJudge(em, { tenantId: TENANT_ID, organizationId: ORG_ID }, RUN_ID, 'custom.draft_agent', {
        source: 'draft',
        sampleRate: 1,
      }),
    ).toBe(false)
    expect(emFindOne).not.toHaveBeenCalled()

    expect(
      await enqueueSampledLiveJudge(em, { tenantId: TENANT_ID, organizationId: ORG_ID }, RUN_ID, 'custom.draft_agent', {
        sampleRate: 1,
      }),
    ).toBe(false)
    expect(emFindOne).toHaveBeenCalledTimes(1)

    // 3. disposeProposalCommand rejects draft proposals with 422
    findOneWithDecryptionMock.mockResolvedValueOnce({
      id: '66666666-6666-4666-8666-666666666666',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      agentId: 'custom.draft_agent',
      runId: RUN_ID,
      source: 'draft',
      disposition: 'pending',
      payload: { options: [] },
    })
    const { container } = makeHarness()
    await expect(
      disposeProposalCommand.execute(
        {
          proposalId: '66666666-6666-4666-8666-666666666666',
          tenantId: TENANT_ID,
          organizationId: ORG_ID,
          disposition: 'approved',
          selectedOptionId: 'opt-1',
        },
        {
          container,
          auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_ID },
        } as never,
      ),
    ).rejects.toMatchObject({ status: 422 })
  })
})
