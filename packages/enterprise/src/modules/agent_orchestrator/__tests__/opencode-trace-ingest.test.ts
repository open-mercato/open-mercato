/**
 * #3628 — OpenCode-runtime runs must record the MCP tool calls they make as
 * trace spans/tool-calls. The runner captures tool parts off the SSE stream —
 * OpenCode's native `type: 'tool'` state machine (`state.status` running →
 * completed/error) as well as the legacy `tool_use` / `tool_result` shape — and,
 * on a successful run, ingests them via `ingestTrace` (correlated on
 * runtime+externalRunId so they land on the run it created).
 */
const createSessionApiKeyMock = jest.fn()
const deleteSessionApiKeyMock = jest.fn()
jest.mock('../lib/guardrails/guardrailService', () => {
  const actual = jest.requireActual('../lib/guardrails/guardrailService')
  return {
    ...actual,
    persistVerdict: async (_ctx: unknown, _scope: unknown, args: { verdict: { checks: unknown[] } }) => args.verdict.checks,
  }
})
jest.mock('@open-mercato/core/modules/api_keys/services/apiKeyService', () => ({
  generateSessionToken: () => 'sess_trace_test_token',
  createSessionApiKey: (...args: unknown[]) => {
    createSessionApiKeyMock(...args)
    return Promise.resolve({ keyId: 'key-1', secret: 'omk_x', sessionToken: 'sess_trace_test_token' })
  },
  deleteSessionApiKey: (...args: unknown[]) => {
    deleteSessionApiKeyMock(...args)
    return Promise.resolve()
  },
}))
const mockObservationSpans: Array<Record<string, unknown>> = []
const mockObservationQueries: Array<Record<string, unknown>> = []
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (_em: unknown, entity: { name?: string }, where: Record<string, unknown>) => {
    if (entity?.name === 'AgentSpan') {
      mockObservationQueries.push(where)
      return Promise.resolve(mockObservationSpans)
    }
    return Promise.resolve([{ role: { id: 'role-caller' } }])
  },
}))
jest.mock('@open-mercato/core/modules/auth/data/entities', () => ({ UserRole: class UserRole {} }))


import { OpenCodeAgentRunner, type OpenCodeRunnerClient } from '../lib/runtime/openCodeAgentRunner'
import { registerFileAgent, getAgentEntry, type AgentRegistryEntry } from '../lib/sdk/defineAgent'
import { aiTools, SUBMIT_OUTCOME_TOOL_ID } from '../ai-tools'
import { compileOutcome } from '../lib/sdk/outcomeSchema'
import { InMemoryAgentRunSessionStore } from '../lib/runtime/agentRunSessionStore'
import { RUN_MANIFEST_SPAN_NAME } from '../lib/trace/runManifest'
import { getTraceIngestAuthority } from '../lib/trace/ingestAuthority'
import type { AiToolDefinition } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/types'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'

const submitOutcomeTool = aiTools.find((t) => t.name === SUBMIT_OUTCOME_TOOL_ID) as AiToolDefinition

const { resultSchema } = compileOutcome({
  kind: 'proposal',
  schema: {
    type: 'object',
    additionalProperties: false,
    required: ['options', 'rationale'],
    properties: {
      options: {
        type: 'array',
        minItems: 1,
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['actions', 'confidence'],
          properties: {
            actions: {
              type: 'array',
              minItems: 1,
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['type', 'payload'],
                properties: {
                  type: { const: 'set_stage' },
                  payload: {
                    type: 'object',
                    additionalProperties: false,
                    required: ['stage'],
                    properties: { stage: { type: 'string', minLength: 1 } },
                  },
                },
              },
            },
            confidence: { type: 'number', minimum: 0, maximum: 1 },
          },
        },
      },
      rationale: { type: 'string', minLength: 1 },
    },
  },
})

const FILE_AGENT_ID = 'support.resolution_advisor_trace_test'

function registerExampleFileAgent(): AgentRegistryEntry {
  const existing = getAgentEntry(FILE_AGENT_ID)
  if (existing) return existing
  const entry: AgentRegistryEntry = {
    id: FILE_AGENT_ID,
    moduleId: 'agent_examples',
    resultKind: 'proposal',
    schema: resultSchema,
    tools: [],
    skills: [],
    subAgents: [],
    label: 'Resolution advisor (file)',
    description: 'Advise on a support ticket.',
    instructions: 'Advise.',
    defaultProvider: 'openai',
    defaultModel: 'gpt-5-mini',
    loop: { maxSteps: 12 },
    runtime: 'opencode',
  }
  registerFileAgent(entry)
  return entry
}

type RecordedCommand = { id: string; input: unknown; ctx: CommandRuntimeContext }

type IngestCommandInput = {
  tenantId: string
  organizationId: string
  payload: {
    runtime: string
    externalRunId: string
    agentId: string
    latencyMs?: number
    spans: Array<{
      name: string
      kind: string
      sequence?: number
      externalSpanId?: string
      attributes?: unknown
      toolCalls?: Array<{ toolName: string; responseSummary?: unknown }>
    }>
  }
}

function findIngestInput(bus: { executed: RecordedCommand[] }): IngestCommandInput | undefined {
  return bus.executed.find((call) => call.id === 'agent_orchestrator.trace.ingest')?.input as
    | IngestCommandInput
    | undefined
}

function findCreateRunInput(bus: { executed: RecordedCommand[] }): Record<string, unknown> | undefined {
  return bus.executed.find((call) => call.id === 'agent_orchestrator.runs.create')?.input as
    | Record<string, unknown>
    | undefined
}

function makeHarness(options: { capturePolicy?: unknown } = {}) {
  const executed: RecordedCommand[] = []
  const commandBus = {
    executed,
    async execute<I, O>(id: string, opts: { input: I; ctx: CommandRuntimeContext }): Promise<{ result: O }> {
      executed.push({ id, input: opts.input, ctx: opts.ctx })
      return { result: { runId: 'run-123' } as unknown as O }
    },
  }
  const rbacService = { loadAcl: async () => ({ isSuperAdmin: false, features: ['agent_orchestrator.agents.run'] }) }
  // `em` needs a `fork()` because the runner forks it for the (mocked) trace ingest.
  const em = { fork: () => ({}) }
  const agentRunSessionStore = new InMemoryAgentRunSessionStore()
  const registrations: Record<string, unknown> = { rbacService, em, agentRunSessionStore, tenantEncryptionService: {} }
  if (options.capturePolicy !== undefined) {
    registrations.moduleConfigService = { getRecord: async () => ({ value: options.capturePolicy }) }
  }
  const container = {
    resolve(name: string) {
      if (name in registrations) return registrations[name]
      throw new Error(`unexpected resolve("${name}")`)
    },
  } as unknown as { resolve: (name: string) => unknown }
  return { commandBus, container }
}

const validOutcome = {
  kind: 'proposal',
  proposal: {
    options: [{ actions: [{ type: 'set_stage', payload: { stage: 'resolved' } }], confidence: 0.9 }],
    rationale: 'Known issue with a documented fix.',
  },
}

/**
 * Fake client that emits OpenCode's native `type: 'tool'` SSE parts SYNCHRONOUSLY
 * at the top of sendMessage (before its first await), so they are captured before
 * the runner reads the outcome — mirroring how OpenCode streams tool parts mid-run
 * ahead of submit_outcome + idle. The same part id is re-emitted as the tool's
 * `state.status` advances (running → completed), exactly as the real server does;
 * the session id rides on `part.sessionID`, not at the top level.
 */
function makeFakeClient(opts: { container: { resolve: (name: string) => unknown } }): OpenCodeRunnerClient {
  let emit: ((event: { type: string; properties: Record<string, unknown> }) => void) | null = null
  const sessionId = 'ses_trace_1'
  const sessionTokenRef = { value: '' }
  return {
    async createSession() {
      return { id: sessionId }
    },
    async sendMessage(_sessionId, message, _options) {
      const tokenMatch = /Session Authorization: (sess_[a-z0-9_]+)/i.exec(message)
      if (tokenMatch) sessionTokenRef.value = tokenMatch[1]
      // Synchronous tool-part emission (before the first await) so the runner
      // captures them prior to reading the outcome. Native OpenCode shape: the
      // call opens at `state.status: running` and closes at `completed`.
      emit?.({
        type: 'message.part.updated',
        properties: { part: { type: 'tool', id: 'prt-1', sessionID: sessionId, callID: 'tc-1', tool: 'load_skill', state: { status: 'running', input: { skillId: 'resolution_playbook' } } } },
      })
      emit?.({
        type: 'message.part.updated',
        properties: { part: { type: 'tool', id: 'prt-1', sessionID: sessionId, callID: 'tc-1', tool: 'load_skill', state: { status: 'completed', input: { skillId: 'resolution_playbook' }, output: { ok: true } } } },
      })
      emit?.({
        type: 'message.part.updated',
        properties: { part: { type: 'tool', id: 'prt-2', sessionID: sessionId, callID: 'tc-2', tool: 'run_skill_script', state: { status: 'running', input: { scriptName: 'lookup_ticket_history' } } } },
      })
      await submitOutcomeTool.handler!(
        { outcome: validOutcome },
        { sessionId: sessionTokenRef.value, container: opts.container } as unknown as Parameters<NonNullable<typeof submitOutcomeTool.handler>>[1],
      )
      setTimeout(() => {
        emit?.({ type: 'session.status', properties: { sessionID: sessionId, status: { type: 'busy' } } })
        emit?.({ type: 'session.status', properties: { sessionID: sessionId, status: { type: 'idle' } } })
      }, 0)
      return {}
    },
    subscribeToEvents(onEvent) {
      emit = onEvent
      return () => {
        emit = null
      }
    },
  }
}

describe('OpenCodeAgentRunner — trace ingestion (#3628)', () => {
  const runCtx = { tenantId: 'tenant-1', organizationId: 'org-1', userId: 'user-1' }
  const API_KEY_ID = '018f6f2a-0000-4000-8000-0000000000dd'
  const KEY_OWNER_ID = '018f6f2a-0000-4000-8000-0000000000bb'

  beforeEach(() => {
    jest.clearAllMocks()
    mockObservationSpans.length = 0
    mockObservationQueries.length = 0
  })

  it('folds MCP tool observations into the matching tool span and the manifest knowledge', async () => {
    mockObservationSpans.push(
      {
        name: 'tool.observation',
        startedAt: new Date('2026-10-28T10:00:00.000Z'),
        attributes: {
          'om.tool.name': 'load_skill',
          'om.knowledge': { 'support.playbook': 'v7' },
          'om.retrieval': [{ source: 'kb', queryHash: 'qh-1', k: 5, hits: [{ ref: 'doc-1', score: 0.9 }] }],
        },
      },
      {
        name: 'tool.observation',
        startedAt: new Date('2026-10-28T10:00:01.000Z'),
        attributes: { 'om.tool.name': 'customers.search', 'om.knowledge': { 'customers.segments': 'v2' }, 'om.retrieval': [] },
      },
    )
    const entry = registerExampleFileAgent()
    const { commandBus, container } = makeHarness()
    const runner = new OpenCodeAgentRunner({
      container: container as never,
      commandBus: commandBus as never,
      openCodeClient: makeFakeClient({ container }),
    })

    await runner.run(entry, { subject: 'observed tools' }, runCtx)

    expect(mockObservationQueries[0]).toMatchObject({
      agentRunId: 'run-123',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      name: 'tool.observation',
    })
    const spans = findIngestInput(commandBus)!.payload.spans
    const loadSkillSpan = spans.find((span) => span.name === 'load_skill')
    expect(loadSkillSpan?.attributes).toEqual({
      'om.knowledge': { 'support.playbook': 'v7' },
      'om.retrieval': [{ source: 'kb', queryHash: 'qh-1', k: 5, hits: [{ ref: 'doc-1', score: 0.9 }] }],
    })
    const scriptSpan = spans.find((span) => span.name === 'run_skill_script')
    expect(scriptSpan?.attributes).toBeUndefined()
    const manifest = spans.find((span) => span.name === RUN_MANIFEST_SPAN_NAME)
    expect((manifest?.attributes as Record<string, unknown>)['om.knowledge']).toEqual({
      'customers.segments': 'v2',
      'support.playbook': 'v7',
    })
  })

  it('ingests captured tool calls as trace spans, correlated on runtime+externalRunId', async () => {
    const entry = registerExampleFileAgent()
    const { commandBus, container } = makeHarness()
    const runner = new OpenCodeAgentRunner({
      container: container as never,
      commandBus: commandBus as never,
      openCodeClient: makeFakeClient({ container }),
    })

    const result = await runner.run(entry, { subject: 'payouts stuck' }, {
      ...runCtx,
      workflowInstanceId: 'workflow-1',
      stepId: 'parallel-review',
    })
    expect(result.kind).toBe('proposal')

    // Assert the run ingested its trace through the audited command with the
    // correct payload. Ingest is idempotent on (runtime, externalRunId), so we
    // assert the first recorded call rather than an exact count.
    const ingestInput = findIngestInput(commandBus)
    expect(ingestInput).toBeTruthy()
    expect({ tenantId: ingestInput!.tenantId, organizationId: ingestInput!.organizationId }).toEqual({
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    })
    const payload = ingestInput!.payload
    expect(payload.runtime).toBe('opencode')
    expect(payload.externalRunId).toBe('ses_trace_1')
    expect(payload.agentId).toBe(FILE_AGENT_ID)
    expect(payload).not.toHaveProperty('workflowInstanceId')
    const ingestContext = commandBus.executed.find((call) => call.id === 'agent_orchestrator.trace.ingest')!.ctx
    expect(getTraceIngestAuthority(ingestContext)).toEqual({
      source: 'opencode',
      runId: 'run-123',
      tenantId: runCtx.tenantId,
      organizationId: runCtx.organizationId,
    })

    const toolNames = payload.spans.flatMap((s) => (s.toolCalls ?? []).map((c) => c.toolName))
    expect(toolNames).toEqual(['load_skill', 'run_skill_script'])
    // The `completed` state for tc-1 folded its output back onto the same span.
    const loadSkillSpan = payload.spans.find((s) => s.name === 'load_skill')
    expect(loadSkillSpan?.toolCalls?.[0]?.responseSummary).toEqual({ ok: true })
  })

  it('still captures the legacy tool_use/tool_result shape from older OpenCode builds', async () => {
    const entry = registerExampleFileAgent()
    const { commandBus, container } = makeHarness()
    let emit: ((event: { type: string; properties: Record<string, unknown> }) => void) | null = null
    const sessionId = 'ses_trace_legacy'
    const client: OpenCodeRunnerClient = {
      async createSession() {
        return { id: sessionId }
      },
      async sendMessage(_s, message) {
        const tokenMatch = /Session Authorization: (sess_[a-z0-9_]+)/i.exec(message)
        emit?.({
          type: 'message.part.updated',
          properties: { sessionID: sessionId, part: { type: 'tool_use', id: 'tc-1', name: 'load_skill', input: { skillId: 'resolution_playbook' } } },
        })
        emit?.({
          type: 'message.part.updated',
          properties: { sessionID: sessionId, part: { type: 'tool_result', tool_use_id: 'tc-1', content: { ok: true } } },
        })
        await submitOutcomeTool.handler!(
          { outcome: validOutcome },
          { sessionId: tokenMatch?.[1] ?? '', container } as unknown as Parameters<NonNullable<typeof submitOutcomeTool.handler>>[1],
        )
        setTimeout(() => {
          emit?.({ type: 'session.status', properties: { sessionID: sessionId, status: { type: 'busy' } } })
          emit?.({ type: 'session.status', properties: { sessionID: sessionId, status: { type: 'idle' } } })
        }, 0)
        return {}
      },
      subscribeToEvents(onEvent) {
        emit = onEvent
        return () => {
          emit = null
        }
      },
    }
    const runner = new OpenCodeAgentRunner({
      container: container as never,
      commandBus: commandBus as never,
      openCodeClient: client,
    })

    await runner.run(entry, { subject: 'legacy parts' }, runCtx)

    // First recorded ingest command (see the note in the previous test): ingest
    // is idempotent on (runtime, externalRunId), so exact call count is not asserted.
    const ingestInput = findIngestInput(commandBus)
    expect(ingestInput).toBeTruthy()
    const loadSkillSpan = ingestInput!.payload.spans.find((s) => s.name === 'load_skill')
    expect(loadSkillSpan?.toolCalls?.[0]?.responseSummary).toEqual({ ok: true })
  })

  it('stamps run latency AND one synthetic span when the run observed no tool calls', async () => {
    const entry = registerExampleFileAgent()
    const { commandBus, container } = makeHarness()
    // A client that submits the outcome but emits no tool parts.
    let emit: ((event: { type: string; properties: Record<string, unknown> }) => void) | null = null
    const sessionId = 'ses_trace_2'
    const client: OpenCodeRunnerClient = {
      async createSession() {
        return { id: sessionId }
      },
      async sendMessage(_s, message) {
        const tokenMatch = /Session Authorization: (sess_[a-z0-9_]+)/i.exec(message)
        await submitOutcomeTool.handler!(
          { outcome: validOutcome },
          { sessionId: tokenMatch?.[1] ?? '', container } as unknown as Parameters<NonNullable<typeof submitOutcomeTool.handler>>[1],
        )
        setTimeout(() => {
          emit?.({ type: 'session.status', properties: { sessionID: sessionId, status: { type: 'busy' } } })
          emit?.({ type: 'session.status', properties: { sessionID: sessionId, status: { type: 'idle' } } })
        }, 0)
        return {}
      },
      subscribeToEvents(onEvent) {
        emit = onEvent
        return () => {
          emit = null
        }
      },
    }
    const runner = new OpenCodeAgentRunner({
      container: container as never,
      commandBus: commandBus as never,
      openCodeClient: client,
    })

    await runner.run(entry, { subject: 'no tools' }, runCtx)
    // The wall-clock latency lands on the run row via the same ingest path
    // (data-honesty: DURATION must not be `—` for a successful OpenCode run).
    const ingestInput = findIngestInput(commandBus)
    expect(ingestInput).toBeTruthy()
    expect(typeof ingestInput!.payload.latencyMs).toBe('number')
    expect(ingestInput!.payload.latencyMs).toBeGreaterThanOrEqual(0)
    // Spans are derived 1:1 from tool calls, so this run produced none — and
    // this used to assert exactly that, pinning the empty list as correct. It is
    // not: `dispositionService` reads a run with no span as unauditable
    // (`trace_incomplete`) and holds its proposal for a human, which made
    // auto-approval unreachable for every toolless OpenCode agent. One synthetic
    // span covering the session is the same answer `buildNativeTracePayload`
    // gives a toolless native run.
    const stepSpans = ingestInput!.payload.spans.filter((candidate) => candidate.kind !== 'system')
    expect(stepSpans).toHaveLength(1)
    const span = stepSpans[0] as { kind: string; sequence: number; startedAt: string }
    expect(span.kind).toBe('llm')
    expect(span.sequence).toBe(0)
    expect(Date.parse(span.startedAt)).not.toBeNaN()
  })

  it('appends one run.manifest span without a resolved model or provider', async () => {
    const entry = registerExampleFileAgent()
    const { commandBus, container } = makeHarness()
    const runner = new OpenCodeAgentRunner({
      container: container as never,
      commandBus: commandBus as never,
      openCodeClient: makeFakeClient({ container }),
    })

    await runner.run(entry, { subject: 'manifest' }, runCtx)

    const spans = findIngestInput(commandBus)!.payload.spans
    const manifests = spans.filter((candidate) => candidate.name === RUN_MANIFEST_SPAN_NAME)
    expect(manifests).toHaveLength(1)
    expect(manifests[0]).toMatchObject({ kind: 'system', externalSpanId: 'run-123:manifest', sequence: spans.length - 1 })
    const attributes = manifests[0].attributes as Record<string, unknown>
    expect(attributes['om.runtime']).toBe('opencode')
    expect(attributes['om.agent.id']).toBe(FILE_AGENT_ID)
    expect(attributes['om.model.declared']).toBe('gpt-5-mini')
    expect(attributes).not.toHaveProperty(['om.model.resolved'])
    expect(attributes).not.toHaveProperty(['om.provider'])
    expect(attributes).not.toHaveProperty(['om.invoker'])
    expect(attributes).not.toHaveProperty(['om.agent.definition_hash'])
    expect(findCreateRunInput(commandBus)).toMatchObject({ invokerKind: 'user' })
    expect(findCreateRunInput(commandBus)?.definitionHash).toMatch(/^sha256:[0-9a-f]{64}$/)
  })

  it('records the deployment default capture in the manifest when the tenant saved no policy', async () => {
    const entry = registerExampleFileAgent()
    const { commandBus, container } = makeHarness()
    const runner = new OpenCodeAgentRunner({
      container: container as never,
      commandBus: commandBus as never,
      openCodeClient: makeFakeClient({ container }),
    })

    await runner.run(entry, { subject: 'capture default' }, runCtx)

    const spans = findIngestInput(commandBus)!.payload.spans
    const manifest = spans.find((candidate) => candidate.name === RUN_MANIFEST_SPAN_NAME)
    expect(findCreateRunInput(commandBus)?.captureLevel).toBe('metadata')
    expect((manifest?.attributes as Record<string, unknown>)['om.capture']).toEqual({
      source: 'deployment',
      retentionDays: 30,
      redactPii: false,
    })
  })

  it('records the tenant capture policy in the manifest', async () => {
    const entry = registerExampleFileAgent()
    const { commandBus, container } = makeHarness({ capturePolicy: { level: 'off', retentionDays: 7 } })
    const runner = new OpenCodeAgentRunner({
      container: container as never,
      commandBus: commandBus as never,
      openCodeClient: makeFakeClient({ container }),
    })

    await runner.run(entry, { subject: 'capture tenant' }, runCtx)

    const spans = findIngestInput(commandBus)!.payload.spans
    const manifest = spans.find((candidate) => candidate.name === RUN_MANIFEST_SPAN_NAME)
    expect(findCreateRunInput(commandBus)?.captureLevel).toBe('off')
    expect((manifest?.attributes as Record<string, unknown>)['om.capture']).toEqual({
      source: 'tenant',
      retentionDays: 7,
      redactPii: false,
    })
  })

  it('stamps the invoker, entry point and correlation id from the run context on the run, not the manifest', async () => {
    const entry = registerExampleFileAgent()
    const { commandBus, container } = makeHarness()
    const runner = new OpenCodeAgentRunner({
      container: container as never,
      commandBus: commandBus as never,
      openCodeClient: makeFakeClient({ container }),
    })

    await runner.run(entry, { subject: 'manifest' }, {
      ...runCtx,
      invoker: { kind: 'api_key', apiKeyId: API_KEY_ID, ownerUserId: KEY_OWNER_ID },
      entryPoint: 'run_api',
      channel: 'chat',
      correlationId: 'corr-1',
    })

    expect(findCreateRunInput(commandBus)).toMatchObject({
      invokerKind: 'api_key',
      invokerUserId: null,
      invokerApiKeyId: API_KEY_ID,
      invokerOwnerUserId: KEY_OWNER_ID,
      entryPoint: 'run_api',
      channel: null,
      correlationId: 'corr-1',
    })
    const spans = findIngestInput(commandBus)!.payload.spans
    const manifest = spans.find((candidate) => candidate.name === RUN_MANIFEST_SPAN_NAME)
    const attributes = manifest?.attributes as Record<string, unknown>
    for (const key of ['om.invoker', 'om.entry_point', 'om.channel', 'om.correlation_id', 'om.principal']) {
      expect(attributes).not.toHaveProperty([key])
    }
  })

  it('writes no run.manifest span when trace capture is off', async () => {
    process.env.OM_AGENT_TRACE_CAPTURE = 'off'
    try {
      const entry = registerExampleFileAgent()
      const { commandBus, container } = makeHarness()
      const runner = new OpenCodeAgentRunner({
        container: container as never,
        commandBus: commandBus as never,
        openCodeClient: makeFakeClient({ container }),
      })

      await runner.run(entry, { subject: 'capture off' }, runCtx)

      const spans = findIngestInput(commandBus)!.payload.spans
      expect(spans.some((candidate) => candidate.name === RUN_MANIFEST_SPAN_NAME)).toBe(false)
    } finally {
      delete process.env.OM_AGENT_TRACE_CAPTURE
    }
  })
})
