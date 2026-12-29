import type { ElevenLabsClient, RemoteAgent, RemoteWebhookToolConfig } from '../lib/client'
import { ElevenLabsApiError } from '../lib/client'
import {
  buildAgentPatch,
  buildDeprovisionPatch,
  buildDisabledOverrides,
  buildWebhookToolConfig,
  executeProvisioning,
  planProvisioning,
  remoteToolNameFor,
  responseTimeoutSecsFor,
  summarizePlan,
  type ProvisioningToolCandidate,
} from '../lib/provisioning'
import { buildAgentMirror, buildConfigSnapshot, computeDrift, readSecurityPosture } from '../lib/mirror'

const searchTool: ProvisioningToolCandidate = {
  name: 'customers.search',
  description: 'Search customers',
  isMutation: false,
  mutationAllowed: false,
  timeoutMs: 12_500,
  inputJsonSchema: {
    type: 'object',
    properties: { query: { type: 'string', minLength: 2 }, limit: { type: 'integer', description: 'Max rows' } },
    required: ['query'],
    additionalProperties: false,
  },
}

const writeTool: ProvisioningToolCandidate = {
  name: 'customers.note_create',
  description: 'Add a note',
  isMutation: true,
  mutationAllowed: true,
  timeoutMs: 500,
  inputJsonSchema: { type: 'object', properties: { conversation_id: { type: 'string' } } },
}

function agentFixture(overrides: Partial<RemoteAgent> = {}): RemoteAgent {
  return {
    agent_id: 'agent_1',
    name: 'Support',
    version_id: 'v1',
    conversation_config: {
      agent: { first_message: 'Hi', language: 'en', prompt: { prompt: 'Be nice', llm: 'gpt', tool_ids: ['foreign_1'], tools: [{ legacy: true }] } },
      tts: { voice_id: 'voice_1' },
      conversation: { max_duration_seconds: 900 },
    },
    platform_settings: {
      auth: { enable_auth: false, allowlist: [{ hostname: 'om.example.com' }] },
      overrides: { conversation_config_override: { agent: { first_message: true, language: false }, tts: { voice_id: true } } },
      workspace_overrides: { webhooks: { send_audio: false } },
    },
    metadata: { updated_at_unix_secs: 1_765_000_000 },
    ...overrides,
  } as RemoteAgent
}

describe('tool config', () => {
  it('names tools with the om_ prefix and keeps the name within 64 chars', () => {
    expect(remoteToolNameFor('customers.search')).toBe('om_customers_search')
    expect(remoteToolNameFor('x'.repeat(100))).toHaveLength(64)
  })

  it('sets the response timeout above the tool timeout with a floor of 5s', () => {
    expect(responseTimeoutSecsFor(500)).toBe(5)
    expect(responseTimeoutSecsFor(12_500)).toBe(14)
    expect(responseTimeoutSecsFor(10_000_000)).toBe(300)
  })

  it('builds a webhook tool with the secret header, passthrough errors and the conversation id variable', () => {
    const { config, shadowed } = buildWebhookToolConfig({
      tool: searchTool,
      publicBaseUrl: 'https://om.example.com/',
      routeKey: 'route_key_1',
      toolSecret: 'omts_secret',
    })
    expect(shadowed).toBe(false)
    expect(config.type).toBe('webhook')
    expect(config.tool_error_handling_mode).toBe('passthrough')
    expect(config.response_timeout_secs).toBeGreaterThan(searchTool.timeoutMs / 1000)
    expect(config.api_schema.url).toBe('https://om.example.com/api/elevenlabs/b/route_key_1/tools/customers.search')
    expect(config.api_schema.method).toBe('POST')
    expect(config.api_schema.request_headers).toEqual({ 'X-OM-Tool-Secret': 'omts_secret' })
    const body = config.api_schema.request_body_schema as { properties: Record<string, Record<string, unknown>>; required: string[] }
    expect(body.properties.conversation_id).toEqual({ type: 'string', dynamic_variable: 'system__conversation_id' })
    expect(body.required).toEqual(expect.arrayContaining(['query', 'conversation_id']))
    expect(body.properties.query).toEqual({ type: 'string', description: 'query' })
    expect(body.properties.limit.description).toBe('Max rows')
    expect(body).not.toHaveProperty('additionalProperties')
  })

  it('reports tools whose own conversation_id argument is shadowed', () => {
    const { shadowed } = buildWebhookToolConfig({ tool: writeTool, publicBaseUrl: 'https://om.example.com', routeKey: 'k', toolSecret: 's' })
    expect(shadowed).toBe(true)
  })
})

describe('overrides', () => {
  it('forces every existing and known override leaf to false', () => {
    const { overrides, previouslyEnabled } = buildDisabledOverrides({ agent: { first_message: true, language: false }, custom: { flag: true } })
    expect(previouslyEnabled).toEqual(['agent.first_message', 'custom.flag'])
    expect(overrides).toEqual({
      agent: { first_message: false, language: false, prompt: { prompt: false } },
      custom: { flag: false },
      tts: { voice_id: false },
      conversation: { text_only: false },
    })
  })
})

describe('planProvisioning', () => {
  const base = {
    candidates: [searchTool, writeTool],
    agent: agentFixture(),
    routeKey: 'route_key_1',
    publicBaseUrl: 'https://om.example.com',
    toolSecret: 'omts_secret',
    webhook: 'create' as const,
    writesEnabled: false,
  }

  it('plans creates, updates, removals and keeps foreign tools', () => {
    const plan = planProvisioning({
      ...base,
      allowedTools: ['customers.search', 'customers.note_create'],
      provisionedTools: { 'customers.search': 'tool_existing', 'old.tool': 'tool_old' },
    })
    const diff = summarizePlan(plan)
    expect(diff.create).toEqual(['customers.note_create'])
    expect(diff.update).toEqual(['customers.search'])
    expect(diff.remove).toEqual(['old.tool'])
    expect(diff.keptForeignToolCount).toBe(1)
    expect(diff.enableAuth).toBe(true)
    expect(diff.overridesToDisable).toEqual(['agent.first_message', 'tts.voice_id'])
    expect(diff.warnings).toEqual(['conversation_id_param_shadowed', 'write_tools_inactive'])
    expect(diff.errors).toEqual([])
  })

  it('blocks when the tool secret or public URL is missing, or a tool is gone', () => {
    const plan = planProvisioning({ ...base, toolSecret: null, publicBaseUrl: null, allowedTools: ['customers.search', 'gone.tool'], provisionedTools: {} })
    expect(plan.errors).toEqual([
      { code: 'tool_secret_missing' },
      { code: 'public_url_missing' },
      { code: 'tool_not_available', toolName: 'gone.tool' },
    ])
    expect(plan.tools).toEqual([])
  })

  it('warns about plain HTTP public URLs and manual webhooks', () => {
    const plan = planProvisioning({ ...base, publicBaseUrl: 'http://localhost:3000', webhook: 'manual', allowedTools: [], provisionedTools: {} })
    expect(plan.warnings).toEqual(['post_call_webhook_manual', 'public_url_not_https'])
  })

  it('uses per-tool writeActive to suppress write_tools_inactive when overridden to direct, and raises it when blocked', () => {
    const activeWrite: ProvisioningToolCandidate = { ...writeTool, writeActive: true }
    const planWhenActive = planProvisioning({
      ...base,
      candidates: [searchTool, activeWrite],
      writesEnabled: false,
      allowedTools: ['customers.note_create'],
      provisionedTools: {},
    })
    expect(planWhenActive.warnings).not.toContain('write_tools_inactive')

    const blockedWrite: ProvisioningToolCandidate = { ...writeTool, writeActive: false }
    const planWhenBlocked = planProvisioning({
      ...base,
      candidates: [searchTool, blockedWrite],
      writesEnabled: true,
      allowedTools: ['customers.note_create'],
      provisionedTools: {},
    })
    expect(planWhenBlocked.warnings).toContain('write_tools_inactive')
  })
})

describe('agent patches', () => {
  it('replaces tool_ids, enables auth, disables overrides and attaches the webhook', () => {
    const patch = buildAgentPatch({ agent: agentFixture(), toolIds: ['foreign_1', 'tool_new'], postCallWebhookId: 'wh_1' }) as {
      conversation_config: { agent: { prompt: Record<string, unknown> } }
      platform_settings: Record<string, Record<string, unknown>>
    }
    expect(patch.conversation_config.agent.prompt).toEqual({ prompt: 'Be nice', llm: 'gpt', tool_ids: ['foreign_1', 'tool_new'] })
    expect(patch.platform_settings.auth).toEqual({ enable_auth: true, allowlist: [{ hostname: 'om.example.com' }] })
    const override = (patch.platform_settings.overrides as { conversation_config_override: Record<string, Record<string, unknown>> }).conversation_config_override
    expect(override.agent.first_message).toBe(false)
    expect(override.tts.voice_id).toBe(false)
    expect(patch.platform_settings.workspace_overrides).toEqual({
      webhooks: { send_audio: false, post_call_webhook_id: 'wh_1', events: ['transcript', 'call_initiation_failure'] },
    })
  })

  it('leaves the webhook untouched when none is attached', () => {
    const patch = buildAgentPatch({ agent: agentFixture(), toolIds: [], postCallWebhookId: null }) as { platform_settings: Record<string, unknown> }
    expect(patch.platform_settings).not.toHaveProperty('workspace_overrides')
  })

  it('removes OM tools and detaches only the OM webhook on deprovision', () => {
    const agent = agentFixture({
      conversation_config: { agent: { prompt: { prompt: 'x', tool_ids: ['foreign_1', 'tool_om'] } } },
      platform_settings: { workspace_overrides: { webhooks: { post_call_webhook_id: 'wh_1' } } },
    } as Partial<RemoteAgent>)
    const patch = buildDeprovisionPatch({ agent, provisionedTools: { a: 'tool_om' }, postCallWebhookId: 'wh_1' }) as {
      conversation_config: { agent: { prompt: { tool_ids: string[] } } }
      platform_settings: { workspace_overrides: { webhooks: Record<string, unknown> } }
    }
    expect(patch.conversation_config.agent.prompt.tool_ids).toEqual(['foreign_1'])
    expect(patch.platform_settings.workspace_overrides.webhooks.post_call_webhook_id).toBeNull()
    const foreignWebhook = buildDeprovisionPatch({ agent, provisionedTools: {}, postCallWebhookId: 'wh_other' })
    expect(foreignWebhook).not.toHaveProperty('platform_settings')
  })
})

function fakeClient(overrides: Partial<ElevenLabsClient> = {}) {
  let counter = 0
  const calls: string[] = []
  const client: ElevenLabsClient = {
    listAgents: jest.fn(),
    getAgent: jest.fn(),
    patchAgent: jest.fn(async (agentId: string) => {
      calls.push(`patch:${agentId}`)
      return agentFixture()
    }),
    listTools: jest.fn(),
    createTool: jest.fn(async (config: RemoteWebhookToolConfig) => {
      counter += 1
      calls.push(`create:${config.name}`)
      return { id: `tool_created_${counter}` }
    }),
    updateTool: jest.fn(async (toolId: string) => {
      calls.push(`update:${toolId}`)
      return { id: toolId }
    }),
    deleteTool: jest.fn(async (toolId: string) => {
      calls.push(`delete:${toolId}`)
    }),
    createWorkspaceWebhook: jest.fn(),
    deleteWorkspaceWebhook: jest.fn(),
    getConversationToken: jest.fn(),
    getConversation: jest.fn(),
    ...overrides,
  } as ElevenLabsClient
  return { client, calls }
}

describe('executeProvisioning', () => {
  const plan = planProvisioning({
    allowedTools: ['customers.search', 'customers.note_create'],
    candidates: [searchTool, writeTool],
    provisionedTools: { 'customers.search': 'tool_existing', 'old.tool': 'tool_old' },
    agent: agentFixture(),
    routeKey: 'k',
    publicBaseUrl: 'https://om.example.com',
    toolSecret: 's',
    webhook: 'create',
    writesEnabled: true,
  })

  it('creates/updates tools, patches the agent, then removes stale tools', async () => {
    const { client, calls } = fakeClient()
    const result = await executeProvisioning({ client, plan, agentId: 'agent_1', branchId: null, agent: agentFixture(), postCallWebhookId: 'wh_1' })
    expect(calls).toEqual(['update:tool_existing', 'create:om_customers_note_create', 'patch:agent_1', 'delete:tool_old'])
    expect(result.provisionedTools).toEqual({ 'customers.search': 'tool_existing', 'customers.note_create': 'tool_created_1' })
    expect(result.failedRemovals).toEqual([])
  })

  it('recreates a tool deleted remotely', async () => {
    const { client, calls } = fakeClient({
      updateTool: jest.fn(async () => {
        throw new ElevenLabsApiError({ code: 'not_found', status: 404, message: 'gone' })
      }),
    })
    const result = await executeProvisioning({ client, plan, agentId: 'agent_1', branchId: null, agent: agentFixture(), postCallWebhookId: null })
    expect(calls.filter((call) => call.startsWith('create:'))).toHaveLength(2)
    expect(result.provisionedTools['customers.search']).toMatch(/^tool_created_/)
  })

  it('rolls back created tools when the agent patch fails', async () => {
    const { client, calls } = fakeClient({
      patchAgent: jest.fn(async () => {
        throw new ElevenLabsApiError({ code: 'upstream_error', status: 500, message: 'boom' })
      }),
    })
    await expect(
      executeProvisioning({ client, plan, agentId: 'agent_1', branchId: null, agent: agentFixture(), postCallWebhookId: null }),
    ).rejects.toThrow('boom')
    expect(calls).toContain('delete:tool_created_1')
    expect(calls).not.toContain('delete:tool_old')
  })

  it('reports failed removals without undoing the successful patch', async () => {
    const { client, calls } = fakeClient({
      deleteTool: jest.fn(async () => {
        throw new ElevenLabsApiError({ code: 'upstream_error', status: 500, message: 'boom' })
      }),
    })
    const result = await executeProvisioning({ client, plan, agentId: 'agent_1', branchId: null, agent: agentFixture(), postCallWebhookId: null })
    expect(result.failedRemovals).toEqual(['tool_old'])
    expect(calls).toContain('patch:agent_1')
  })
})

describe('mirror and drift', () => {
  it('mirrors the agent configuration', () => {
    const mirror = buildAgentMirror(agentFixture())
    expect(mirror).toMatchObject({
      agentId: 'agent_1',
      name: 'Support',
      firstMessage: 'Hi',
      language: 'en',
      prompt: 'Be nice',
      llm: 'gpt',
      voiceId: 'voice_1',
      maxDurationSeconds: 900,
      toolIds: ['foreign_1'],
      versionId: 'v1',
    })
    expect(buildConfigSnapshot(agentFixture())).toHaveProperty('security')
    expect(readSecurityPosture(agentFixture())).toEqual({ authEnabled: false, enabledOverrides: ['agent.first_message', 'tts.voice_id'] })
  })

  it('detects drift by version id', () => {
    expect(computeDrift({ snapshotVersionId: 'v1' }, agentFixture()).status).toBe('in_sync')
    expect(computeDrift({ snapshotVersionId: 'v0' }, agentFixture()).status).toBe('drifted')
  })

  it('falls back to the updated timestamp when versions are absent', () => {
    const agent = agentFixture({ version_id: null } as Partial<RemoteAgent>)
    const same = new Date(1_765_000_000 * 1000)
    expect(computeDrift({ snapshotVersionId: null, remoteUpdatedAt: same }, agent).status).toBe('in_sync')
    expect(computeDrift({ snapshotVersionId: null, remoteUpdatedAt: new Date(0) }, agent).status).toBe('drifted')
  })

  it('warns about disabled auth on provisioned bindings, enabled overrides and missing agents', () => {
    const drift = computeDrift({ snapshotVersionId: 'v1', provisionedTools: { a: 'tool' } }, agentFixture())
    expect(drift.warnings).toEqual(['auth_disabled', 'overrides_enabled'])
    expect(computeDrift({ snapshotVersionId: 'v1' }, null)).toMatchObject({ status: 'unknown', warnings: ['remote_agent_missing'] })
  })
})
