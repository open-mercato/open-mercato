import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import type { ElevenLabsClient, RemoteAgent } from '../lib/client'
import { ElevenLabsAgentBinding } from '../data/entities'
import { ELEVENLABS_INTEGRATION_ID, ELEVENLABS_RUNTIME_STATE_ID } from '../lib/constants'
import { deprovisionToolsCommand, provisionToolsCommand } from '../commands/provisioning'

const mockExecute = jest.fn(async () => [])
const mockFindOne = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOne(...args),
}))

jest.mock('@open-mercato/shared/lib/commands/helpers', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/commands/helpers'),
  emitCrudSideEffects: jest.fn(async () => undefined),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback?: string) => fallback ?? _key }),
}))

jest.mock('../lib/tool-candidates', () => ({
  loadToolCandidates: async () => [
    {
      name: 'customers.search',
      displayName: 'Search',
      description: 'Search customers',
      isMutation: false,
      mutationAllowed: false,
      requiredFeatures: [],
      timeoutMs: 8000,
      subjectArg: null,
      inputJsonSchema: { type: 'object', properties: { query: { type: 'string' } } },
    },
  ],
  areExternalWritesEnabled: async () => false,
}))

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const BINDING_ID = '33333333-3333-4333-8333-333333333333'
const PUBLIC_URL = 'https://om.example.com'

const agent: RemoteAgent = {
  agent_id: 'agent_1',
  version_id: 'v2',
  conversation_config: { agent: { prompt: { prompt: 'p', tool_ids: [] } } },
  platform_settings: { auth: { enable_auth: false }, overrides: { conversation_config_override: { agent: { language: true } } } },
} as RemoteAgent

function makeClient() {
  const client = {
    getAgent: jest.fn(async (_agentId: string, _options?: unknown): Promise<RemoteAgent> => agent),
    patchAgent: jest.fn(async (_agentId: string, _patch: Record<string, unknown>, _options?: unknown): Promise<RemoteAgent> => ({ ...agent, version_id: 'v3' })),
    createTool: jest.fn(async (_config: unknown) => ({ id: 'tool_new' })),
    updateTool: jest.fn(),
    deleteTool: jest.fn(async (_toolId: string): Promise<void> => undefined),
    createWorkspaceWebhook: jest.fn(async (_input: { name: string; webhookUrl: string }) => ({ webhookId: 'wh_1', webhookSecret: 'whsec_generated' })),
  }
  return client as typeof client & Partial<ElevenLabsClient>
}

function makeStore(initial: Record<string, Record<string, unknown>>) {
  const data = new Map(Object.entries(initial))
  return {
    data,
    getRaw: jest.fn(async (id: string) => data.get(id) ?? null),
    save: jest.fn(async (id: string, value: Record<string, unknown>) => { data.set(id, value) }),
  }
}

function makeCtx(client: ReturnType<typeof makeClient>, store: ReturnType<typeof makeStore>): CommandRuntimeContext {
  const em = { fork: () => em, flush: jest.fn(async () => undefined), execute: mockExecute }
  const services: Record<string, unknown> = {
    em,
    dataEngine: {},
    integrationCredentialsService: store,
    elevenLabsClientFactory: async () => client,
  }
  return {
    container: { resolve: (name: string) => services[name] } as unknown as CommandRuntimeContext['container'],
    auth: { sub: 'user-1', tenantId: TENANT, orgId: ORG } as CommandRuntimeContext['auth'],
    organizationScope: null,
    selectedOrganizationId: ORG,
    organizationIds: [ORG],
  }
}

function binding(overrides: Partial<ElevenLabsAgentBinding> = {}): ElevenLabsAgentBinding {
  const record = new ElevenLabsAgentBinding()
  Object.assign(record, {
    id: BINDING_ID,
    tenantId: TENANT,
    organizationId: ORG,
    key: 'support',
    routeKey: 'route_key_1',
    name: 'Support',
    remoteAgentId: 'agent_1',
    remoteBranchId: null,
    allowedTools: ['customers.search'],
    provisionedTools: {},
    createdAt: new Date(),
    updatedAt: new Date(),
    deletedAt: null,
    ...overrides,
  })
  return record
}

const originalEnv = process.env.OM_ELEVENLABS_PUBLIC_BASE_URL

beforeEach(() => {
  jest.clearAllMocks()
  process.env.OM_ELEVENLABS_PUBLIC_BASE_URL = PUBLIC_URL
})

afterAll(() => {
  if (originalEnv === undefined) delete process.env.OM_ELEVENLABS_PUBLIC_BASE_URL
  else process.env.OM_ELEVENLABS_PUBLIC_BASE_URL = originalEnv
})

describe('elevenlabs.binding.provision_tools', () => {
  it('returns the diff without remote writes on dry run', async () => {
    const client = makeClient()
    const store = makeStore({ [ELEVENLABS_INTEGRATION_ID]: { apiKey: 'xi_key', toolSecret: 'omts_secret' } })
    mockFindOne.mockResolvedValue(binding())
    const result = await provisionToolsCommand.execute({ id: BINDING_ID, dryRun: true }, makeCtx(client, store))
    expect(result.dryRun).toBe(true)
    expect(result.diff).toMatchObject({ create: ['customers.search'], enableAuth: true, webhook: 'create', overridesToDisable: ['agent.language'] })
    expect(client.createTool).not.toHaveBeenCalled()
    expect(client.patchAgent).not.toHaveBeenCalled()
    expect(client.createWorkspaceWebhook).not.toHaveBeenCalled()
  })

  it('blocks when the tool secret is missing', async () => {
    const client = makeClient()
    const store = makeStore({ [ELEVENLABS_INTEGRATION_ID]: { apiKey: 'xi_key' } })
    mockFindOne.mockResolvedValue(binding())
    await expect(provisionToolsCommand.execute({ id: BINDING_ID }, makeCtx(client, store))).rejects.toMatchObject({ status: 400 })
    expect(client.createTool).not.toHaveBeenCalled()
  })

  it('creates the webhook, stores its secret, provisions tools and attaches the webhook', async () => {
    const client = makeClient()
    const store = makeStore({ [ELEVENLABS_INTEGRATION_ID]: { apiKey: 'xi_key', region: 'eu', toolSecret: 'omts_secret' } })
    const record = binding()
    mockFindOne.mockResolvedValue(record)
    const result = await provisionToolsCommand.execute({ id: BINDING_ID }, makeCtx(client, store))

    const webhookInput = client.createWorkspaceWebhook.mock.calls[0][0] as { webhookUrl: string }
    expect(webhookInput.webhookUrl).toMatch(/^https:\/\/om\.example\.com\/api\/elevenlabs\/webhooks\/post-call\/[A-Za-z0-9_-]{32}$/)
    expect(store.data.get(ELEVENLABS_INTEGRATION_ID)).toEqual({ apiKey: 'xi_key', region: 'eu', toolSecret: 'omts_secret', postCallWebhookSecret: 'whsec_generated' })
    expect(store.data.get(ELEVENLABS_RUNTIME_STATE_ID)).toMatchObject({ postCallWebhookId: 'wh_1' })
    const routeKey = webhookInput.webhookUrl.split('/').pop()
    expect(mockExecute).toHaveBeenCalledWith(expect.stringContaining('insert into "elevenlabs_webhook_route_keys"'), [routeKey, expect.any(String), expect.any(String)])

    const toolConfig = client.createTool.mock.calls[0][0] as { api_schema: { url: string; request_headers: Record<string, string> } }
    expect(toolConfig.api_schema.url).toBe('https://om.example.com/api/elevenlabs/b/route_key_1/tools/customers.search')
    expect(toolConfig.api_schema.request_headers['X-OM-Tool-Secret']).toBe('omts_secret')

    const patch = client.patchAgent.mock.calls[0][1] as { platform_settings: Record<string, Record<string, unknown>> }
    expect(patch.platform_settings.auth.enable_auth).toBe(true)
    expect((patch.platform_settings.workspace_overrides.webhooks as Record<string, unknown>).post_call_webhook_id).toBe('wh_1')

    expect(result.provisionedTools).toEqual({ 'customers.search': 'tool_new' })
    expect(record.provisionedTools).toEqual({ 'customers.search': 'tool_new' })
    expect(record.snapshotVersionId).toBe('v3')
  })

  it('reuses an existing OM webhook', async () => {
    const client = makeClient()
    const store = makeStore({
      [ELEVENLABS_INTEGRATION_ID]: { apiKey: 'xi_key', toolSecret: 'omts_secret', postCallWebhookSecret: 'whsec_old' },
      [ELEVENLABS_RUNTIME_STATE_ID]: { postCallWebhookId: 'wh_existing' },
    })
    mockFindOne.mockResolvedValue(binding())
    await provisionToolsCommand.execute({ id: BINDING_ID }, makeCtx(client, store))
    expect(client.createWorkspaceWebhook).not.toHaveBeenCalled()
    const patch = client.patchAgent.mock.calls[0][1] as { platform_settings: Record<string, Record<string, Record<string, unknown>>> }
    expect(patch.platform_settings.workspace_overrides.webhooks.post_call_webhook_id).toBe('wh_existing')
  })
})

describe('elevenlabs.binding.deprovision_tools', () => {
  it('detaches the webhook before deleting tools and clears provisioned state', async () => {
    const client = makeClient()
    client.getAgent.mockResolvedValue({
      ...agent,
      conversation_config: { agent: { prompt: { tool_ids: ['foreign', 'tool_new'] } } },
      platform_settings: { workspace_overrides: { webhooks: { post_call_webhook_id: 'wh_1' } } },
    } as RemoteAgent)
    const store = makeStore({ [ELEVENLABS_RUNTIME_STATE_ID]: { postCallWebhookId: 'wh_1' } })
    const record = binding({ provisionedTools: { 'customers.search': 'tool_new' } })
    mockFindOne.mockResolvedValue(record)
    const order: string[] = []
    client.patchAgent.mockImplementation(async (): Promise<RemoteAgent> => { order.push('patch'); return agent })
    client.deleteTool.mockImplementation(async () => { order.push('delete') })
    const result = await deprovisionToolsCommand.execute({ id: BINDING_ID }, makeCtx(client, store))
    expect(order).toEqual(['patch', 'delete'])
    const patch = client.patchAgent.mock.calls[0][1] as {
      conversation_config: { agent: { prompt: { tool_ids: string[] } } }
      platform_settings: { workspace_overrides: { webhooks: Record<string, unknown> } }
    }
    expect(patch.conversation_config.agent.prompt.tool_ids).toEqual(['foreign'])
    expect(patch.platform_settings.workspace_overrides.webhooks.post_call_webhook_id).toBeNull()
    expect(result.removedToolIds).toEqual(['tool_new'])
    expect(record.provisionedTools).toEqual({})
    expect(client.createWorkspaceWebhook).not.toHaveBeenCalled()
  })
})
