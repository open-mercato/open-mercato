/** @jest-environment node */
/**
 * Integration test for #10624 across the OpenCodeAgentRunner -> AgentWorkspaceManager boundary.
 * Verifies that file-enabled runs acquire a tenant-segmented random workspace directory
 * (never named after the run's MCP session token), serialize concurrent leases even when
 * OM_OPENCODE_POOL_SIZE > 1, expose only the non-token sandbox path in the prompt, and wipe
 * the run directory on completion.
 */
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

const SESSION_TOKEN = 'omsess_integration_secret_token_10624'

jest.mock('../lib/guardrails/guardrailService', () => {
  const actual = jest.requireActual('../lib/guardrails/guardrailService')
  return {
    ...actual,
    persistVerdict: async (_ctx: unknown, _scope: unknown, args: { verdict: { checks: unknown[] } }) => args.verdict.checks,
  }
})
jest.mock('@open-mercato/core/modules/api_keys/services/apiKeyService', () => ({
  generateSessionToken: () => SESSION_TOKEN,
  createSessionApiKey: async () => ({ keyId: 'key-10624', secret: 'omk_x', sessionToken: SESSION_TOKEN }),
  deleteSessionApiKey: async () => undefined,
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: () => Promise.resolve([{ role: { id: 'role-caller' } }]),
}))
jest.mock('@open-mercato/core/modules/auth/data/entities', () => ({ UserRole: class UserRole {} }))

import { OpenCodeAgentRunner, type OpenCodeRunnerClient } from '../lib/runtime/openCodeAgentRunner'
import { AgentWorkspaceManager } from '../lib/runtime/agentWorkspaceManager'
import { InMemoryAgentRunSessionStore } from '../lib/runtime/agentRunSessionStore'
import { registerFileAgent, getAgentEntry, type AgentRegistryEntry } from '../lib/sdk/defineAgent'
import { compileOutcome } from '../lib/sdk/outcomeSchema'
import { aiTools, SUBMIT_OUTCOME_TOOL_ID } from '../ai-tools'
import type { AiToolDefinition } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/types'

const TENANT_A = '11111111-1111-4111-8111-111111111111'
const TENANT_B = '22222222-2222-4222-8222-222222222222'
const ORG_ID = '33333333-3333-4333-8333-333333333333'
const FILE_AGENT_ID = 'ops.workspace_isolation_10624'

const submitOutcomeTool = aiTools.find((t) => t.name === SUBMIT_OUTCOME_TOOL_ID) as AiToolDefinition

const { resultSchema } = compileOutcome({
  kind: 'research',
  schema: {
    type: 'object',
    additionalProperties: false,
    required: ['summary'],
    properties: {
      summary: { type: 'string', minLength: 1 },
    },
  },
})

function ensureFileAgent(): AgentRegistryEntry {
  const existing = getAgentEntry(FILE_AGENT_ID)
  if (existing) return existing
  const entry: AgentRegistryEntry = {
    id: FILE_AGENT_ID,
    moduleId: 'agent_examples',
    resultKind: 'research',
    schema: resultSchema,
    tools: [],
    skills: [],
    subAgents: [],
    label: 'Workspace isolation test agent',
    description: 'Verifies #10624 workspace directory isolation.',
    instructions: 'Return a summary.',
    defaultProvider: 'anthropic',
    defaultModel: 'claude-sonnet-4-6',
    loop: { maxSteps: 4 },
    runtime: 'opencode',
    files: { enabled: true, inputs: true, outputs: true, bash: false },
  }
  registerFileAgent(entry)
  return entry
}

describe('OpenCodeAgentRunner workspace isolation (#10624)', () => {
  let workspaceRoot: string
  const originalFilesEnabled = process.env.OM_OPENCODE_FILES_ENABLED
  const originalPoolSize = process.env.OM_OPENCODE_POOL_SIZE

  beforeEach(async () => {
    workspaceRoot = await mkdtemp(path.join(tmpdir(), 'om-opencode-10624-'))
    process.env.OM_OPENCODE_FILES_ENABLED = 'true'
    process.env.OM_OPENCODE_POOL_SIZE = '4'
  })

  afterEach(async () => {
    if (originalFilesEnabled === undefined) delete process.env.OM_OPENCODE_FILES_ENABLED
    else process.env.OM_OPENCODE_FILES_ENABLED = originalFilesEnabled
    if (originalPoolSize === undefined) delete process.env.OM_OPENCODE_POOL_SIZE
    else process.env.OM_OPENCODE_POOL_SIZE = originalPoolSize
    await rm(workspaceRoot, { recursive: true, force: true })
  })

  it('acquires a tenant-scoped random dir, omits the session token from filesystem and sandbox path, and wipes on release', async () => {
    const entry = ensureFileAgent()
    const workspaceManager = new AgentWorkspaceManager({ workspaceRoot, containerRoot: '/container/work' })
    const acquireSpy = jest.spyOn(workspaceManager, 'acquire')
    const store = new InMemoryAgentRunSessionStore()

    const rbacService = {
      loadAcl: async () => ({ isSuperAdmin: false, features: ['agent_orchestrator.agents.run'] }),
      getEffectiveFeatures: async () => ['agent_orchestrator.agents.run'],
    }
    const em = { fork: () => ({}) }
    const registrations: Record<string, unknown> = {
      rbacService,
      em,
      agentRunSessionStore: store,
      agentWorkspaceManager: workspaceManager,
    }
    const container = {
      resolve(name: string) {
        if (name in registrations) return registrations[name]
        throw new Error(`unexpected resolve("${name}")`)
      },
    }
    const commandBus = {
      async execute<I, O>(id: string, _opts: { input: I }): Promise<{ result: O }> {
        if (id === 'agent_orchestrator.runs.create') return { result: { runId: 'run-10624' } as unknown as O }
        return { result: { runId: 'run-10624' } as unknown as O }
      },
    }

    let capturedMessage = ''
    let tenantEntriesDuringRun: string[] = []
    let runEntriesDuringRun: string[] = []
    let secondPromise: Promise<Awaited<ReturnType<AgentWorkspaceManager['acquire']>>> | null = null
    let emit: ((event: { type: string; properties: Record<string, unknown> }) => void) | null = null

    const client: OpenCodeRunnerClient = {
      async createSession() {
        return { id: 'ses_10624' }
      },
      subscribeToEvents(onEvent) {
        emit = onEvent
        return () => {
          emit = null
        }
      },
      async sendMessage(_sessionId, message) {
        capturedMessage = message
        tenantEntriesDuringRun = await readdir(workspaceRoot)
        expect(tenantEntriesDuringRun).toEqual([`t-${TENANT_A}`])
        runEntriesDuringRun = await readdir(path.join(workspaceRoot, `t-${TENANT_A}`))

        // Concurrency check: while this run holds the lease, a second tenant cannot create a dir beside it.
        let secondAcquired = false
        secondPromise = workspaceManager.acquire({ tenantId: TENANT_B }).then((lease) => {
          secondAcquired = true
          return lease
        })
        await new Promise<void>((resolve) => setImmediate(resolve))
        expect(secondAcquired).toBe(false)
        expect(await readdir(workspaceRoot)).toEqual([`t-${TENANT_A}`])

        await submitOutcomeTool.handler!(
          { outcome: { kind: 'research', data: { summary: 'done' } } },
          { sessionId: SESSION_TOKEN, container } as unknown as Parameters<NonNullable<typeof submitOutcomeTool.handler>>[1],
        )
        setTimeout(() => {
          emit?.({ type: 'session.status', properties: { sessionID: 'ses_10624', status: { type: 'busy' } } })
          emit?.({ type: 'session.status', properties: { sessionID: 'ses_10624', status: { type: 'idle' } } })
        }, 0)
        return {}
      },
    }

    const runner = new OpenCodeAgentRunner({
      container: container as never,
      commandBus: commandBus as never,
      openCodeClient: client,
    })
    let result: Awaited<ReturnType<OpenCodeAgentRunner['run']>>
    try {
      result = await runner.run(entry, { question: 'check isolation' }, {
        tenantId: TENANT_A,
        organizationId: ORG_ID,
        userId: 'user-10624',
      })
    } finally {
      if (secondPromise) await (await secondPromise).release()
    }

    expect(result).toEqual({ kind: 'research', data: { summary: 'done' } })
    expect(acquireSpy).toHaveBeenCalledTimes(2)
    expect(acquireSpy).toHaveBeenNthCalledWith(1, { tenantId: TENANT_A })
    expect(runEntriesDuringRun).toHaveLength(1)
    expect(runEntriesDuringRun[0]).toMatch(/^[0-9a-f]{32}$/)
    expect(runEntriesDuringRun[0]).not.toContain(SESSION_TOKEN)

    const sandboxMatch = capturedMessage.match(/\[File sandbox:[\s\S]*?\]/)
    expect(sandboxMatch).not.toBeNull()
    const sandboxSection = sandboxMatch![0]
    expect(sandboxSection).toContain(`/container/work/t-${TENANT_A}/${runEntriesDuringRun[0]}/out/`)
    expect(sandboxSection).toContain(`/container/work/t-${TENANT_A}/${runEntriesDuringRun[0]}/in/`)
    expect(sandboxSection).not.toContain(SESSION_TOKEN)

    // Runner finally block must wipe the run directory.
    expect(await readdir(path.join(workspaceRoot, `t-${TENANT_A}`))).toEqual([])
  })
})
