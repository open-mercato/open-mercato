import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { ElevenLabsApiError, type ElevenLabsClient, type RemoteAgent } from '../lib/client'
import { ElevenLabsAgentBinding } from '../data/entities'
import { ELEVENLABS_INTEGRATION_ID, ELEVENLABS_RUNTIME_STATE_ID } from '../lib/constants'
import {
  ELEVENLABS_PROVISIONING_LEASE_MS,
  PROVISIONING_IN_PROGRESS_CODE,
  deprovisionToolsCommand,
  provisionToolsCommand,
} from '../commands/provisioning'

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

let currentRow: ElevenLabsAgentBinding | null = null

function useBinding(record: ElevenLabsAgentBinding | null): void {
  currentRow = record
  mockFindOne.mockResolvedValue(record)
}

type LeaseWhere = {
  id?: string
  provisioningStartedAt?: Date | null
  $or?: Array<{ provisioningStartedAt: null | { $lt: Date } }>
}

/** Mirrors the conditional lease updates against the single shared binding row. */
function leaseMatches(row: ElevenLabsAgentBinding, where: LeaseWhere): boolean {
  if (where.id && where.id !== row.id) return false
  const startedAt = row.provisioningStartedAt ?? null
  if (where.$or) {
    return where.$or.some((clause) => {
      const condition = clause.provisioningStartedAt
      if (condition === null) return startedAt === null
      return startedAt !== null && startedAt.getTime() < condition.$lt.getTime()
    })
  }
  if ('provisioningStartedAt' in where) {
    const expected = where.provisioningStartedAt ?? null
    if (expected === null) return startedAt === null
    return startedAt !== null && startedAt.getTime() === expected.getTime()
  }
  return true
}

function makeCtx(client: ReturnType<typeof makeClient>, store: ReturnType<typeof makeStore>, request?: Request): CommandRuntimeContext {
  const nativeUpdate = jest.fn(async (_entity: unknown, where: LeaseWhere, data: Partial<ElevenLabsAgentBinding>) => {
    if (!currentRow || !leaseMatches(currentRow, where)) return 0
    Object.assign(currentRow, data)
    return 1
  })
  const em = { fork: () => em, flush: jest.fn(async () => undefined), execute: mockExecute, nativeUpdate }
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
    ...(request ? { request } : {}),
  }
}

function staleRequest(expected: Date): Request {
  return new Request('https://om.example.com/api/elevenlabs/bindings/x/provision-tools', {
    method: 'POST',
    headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: expected.toISOString() },
  })
}

function remoteUnavailable(): Error {
  return new ElevenLabsApiError({ status: 503, code: 'upstream_error', message: '[internal] unavailable' })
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
    useBinding(binding())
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
    useBinding(binding())
    await expect(provisionToolsCommand.execute({ id: BINDING_ID }, makeCtx(client, store))).rejects.toMatchObject({ status: 400 })
    expect(client.createTool).not.toHaveBeenCalled()
  })

  it('creates the webhook, stores its secret, provisions tools and attaches the webhook', async () => {
    const client = makeClient()
    const store = makeStore({ [ELEVENLABS_INTEGRATION_ID]: { apiKey: 'xi_key', region: 'eu', toolSecret: 'omts_secret' } })
    const record = binding()
    useBinding(record)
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
    useBinding(binding())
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
    useBinding(record)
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

describe('failed remote deletions are kept and retried', () => {
  it('keeps a tool whose deletion failed during provisioning and deletes it on the next run', async () => {
    const client = makeClient()
    client.getAgent.mockResolvedValue({
      ...agent,
      conversation_config: { agent: { prompt: { prompt: 'p', tool_ids: ['foreign', 'tool_old'] } } },
    } as RemoteAgent)
    client.updateTool.mockImplementation(async (toolId: string) => ({ id: toolId }))
    client.deleteTool.mockRejectedValueOnce(remoteUnavailable())
    const store = makeStore({
      [ELEVENLABS_INTEGRATION_ID]: { apiKey: 'xi_key', toolSecret: 'omts_secret' },
      [ELEVENLABS_RUNTIME_STATE_ID]: { postCallWebhookId: 'wh_1' },
    })
    const record = binding({ provisionedTools: { 'orders.search': 'tool_old' } })
    useBinding(record)

    const first = await provisionToolsCommand.execute({ id: BINDING_ID }, makeCtx(client, store))
    expect(first.failedRemovals).toEqual(['tool_old'])
    expect(record.provisionedTools).toEqual({ 'customers.search': 'tool_new' })
    expect(record.pendingToolRemovals).toEqual(['tool_old'])

    client.getAgent.mockResolvedValue({
      ...agent,
      conversation_config: { agent: { prompt: { prompt: 'p', tool_ids: ['foreign', 'tool_new', 'tool_old'] } } },
    } as RemoteAgent)
    const preview = await provisionToolsCommand.execute({ id: BINDING_ID, dryRun: true }, makeCtx(client, store))
    expect(preview.diff.retryRemovals).toEqual(['tool_old'])
    expect(preview.diff.keptForeignToolCount).toBe(1)
    expect(preview.failedRemovals).toEqual(['tool_old'])

    client.deleteTool.mockClear()
    client.patchAgent.mockClear()
    const second = await provisionToolsCommand.execute({ id: BINDING_ID }, makeCtx(client, store))
    const patch = client.patchAgent.mock.calls[0][1] as { conversation_config: { agent: { prompt: { tool_ids: string[] } } } }
    expect(patch.conversation_config.agent.prompt.tool_ids).toEqual(['foreign', 'tool_new'])
    expect(client.deleteTool).toHaveBeenCalledWith('tool_old')
    expect(second.failedRemovals).toEqual([])
    expect(record.pendingToolRemovals).toEqual([])
  })

  it('keeps failed deletions after removal, reports them, and retries them on the next removal', async () => {
    const client = makeClient()
    client.getAgent.mockResolvedValue({
      ...agent,
      conversation_config: { agent: { prompt: { tool_ids: ['foreign', 'tool_a', 'tool_b'] } } },
    } as RemoteAgent)
    client.deleteTool.mockImplementation(async (toolId: string) => {
      if (toolId === 'tool_b') throw remoteUnavailable()
    })
    const store = makeStore({})
    const record = binding({ provisionedTools: { 'customers.search': 'tool_a', 'orders.search': 'tool_b' } })
    useBinding(record)

    const first = await deprovisionToolsCommand.execute({ id: BINDING_ID }, makeCtx(client, store))
    expect(first).toMatchObject({ removedToolIds: ['tool_a'], failedRemovals: ['tool_b'] })
    expect(record.provisionedTools).toEqual({})
    expect(record.pendingToolRemovals).toEqual(['tool_b'])

    client.deleteTool.mockReset()
    client.deleteTool.mockResolvedValue(undefined)
    client.getAgent.mockResolvedValue({
      ...agent,
      conversation_config: { agent: { prompt: { tool_ids: ['foreign', 'tool_b'] } } },
    } as RemoteAgent)
    client.patchAgent.mockClear()
    const second = await deprovisionToolsCommand.execute({ id: BINDING_ID }, makeCtx(client, store))
    const patch = client.patchAgent.mock.calls[0][1] as { conversation_config: { agent: { prompt: { tool_ids: string[] } } } }
    expect(patch.conversation_config.agent.prompt.tool_ids).toEqual(['foreign'])
    expect(client.deleteTool).toHaveBeenCalledWith('tool_b')
    expect(second).toMatchObject({ removedToolIds: ['tool_b'], failedRemovals: [] })
    expect(record.pendingToolRemovals).toEqual([])
  })
})

describe('provisioning is fenced per binding and honours the binding version', () => {
  it('lets one of two concurrent provisions proceed and refuses the other', async () => {
    const client = makeClient()
    let releaseAgent: () => void = () => undefined
    const agentGate = new Promise<void>((resolve) => { releaseAgent = resolve })
    client.getAgent.mockImplementation(async () => {
      await agentGate
      return agent
    })
    const store = makeStore({
      [ELEVENLABS_INTEGRATION_ID]: { apiKey: 'xi_key', toolSecret: 'omts_secret' },
      [ELEVENLABS_RUNTIME_STATE_ID]: { postCallWebhookId: 'wh_1' },
    })
    const record = binding()
    useBinding(record)

    const first = provisionToolsCommand.execute({ id: BINDING_ID }, makeCtx(client, store))
    const second = provisionToolsCommand.execute({ id: BINDING_ID }, makeCtx(client, store))
    await expect(second).rejects.toMatchObject({ status: 409, body: { code: PROVISIONING_IN_PROGRESS_CODE } })
    expect(record.provisioningStartedAt).toBeInstanceOf(Date)
    releaseAgent()
    await expect(first).resolves.toMatchObject({ provisionedTools: { 'customers.search': 'tool_new' } })

    expect(client.createTool).toHaveBeenCalledTimes(1)
    expect(client.patchAgent).toHaveBeenCalledTimes(1)
    expect(record.provisioningStartedAt ?? null).toBeNull()

    await expect(deprovisionToolsCommand.execute({ id: BINDING_ID }, makeCtx(client, store))).resolves.toMatchObject({ removedToolIds: ['tool_new'] })
  })

  it('takes over a lease left behind by a crashed run once it expired', async () => {
    const client = makeClient()
    const store = makeStore({
      [ELEVENLABS_INTEGRATION_ID]: { apiKey: 'xi_key', toolSecret: 'omts_secret' },
      [ELEVENLABS_RUNTIME_STATE_ID]: { postCallWebhookId: 'wh_1' },
    })
    const blocked = binding({ provisioningStartedAt: new Date(Date.now() - 1000) })
    useBinding(blocked)
    await expect(provisionToolsCommand.execute({ id: BINDING_ID }, makeCtx(client, store))).rejects.toMatchObject({ status: 409 })
    expect(client.createTool).not.toHaveBeenCalled()

    const expired = binding({ provisioningStartedAt: new Date(Date.now() - ELEVENLABS_PROVISIONING_LEASE_MS - 1000) })
    useBinding(expired)
    await expect(provisionToolsCommand.execute({ id: BINDING_ID }, makeCtx(client, store))).resolves.toMatchObject({ dryRun: false })
    expect(expired.provisioningStartedAt ?? null).toBeNull()
  })

  it('rejects a stale preview, apply and removal with 409 and releases the lease', async () => {
    const client = makeClient()
    const store = makeStore({ [ELEVENLABS_INTEGRATION_ID]: { apiKey: 'xi_key', toolSecret: 'omts_secret' } })
    const updatedAt = new Date('2026-12-16T10:00:00.000Z')
    const record = binding({ updatedAt, provisionedTools: { 'customers.search': 'tool_new' } })
    useBinding(record)
    const stale = new Date('2026-12-16T09:00:00.000Z')
    const conflict = { status: 409, body: { code: 'optimistic_lock_conflict', currentUpdatedAt: updatedAt.toISOString() } }

    await expect(provisionToolsCommand.execute({ id: BINDING_ID, dryRun: true }, makeCtx(client, store, staleRequest(stale)))).rejects.toMatchObject(conflict)
    await expect(provisionToolsCommand.execute({ id: BINDING_ID }, makeCtx(client, store, staleRequest(stale)))).rejects.toMatchObject(conflict)
    await expect(deprovisionToolsCommand.execute({ id: BINDING_ID }, makeCtx(client, store, staleRequest(stale)))).rejects.toMatchObject(conflict)
    expect(client.getAgent).not.toHaveBeenCalled()
    expect(client.patchAgent).not.toHaveBeenCalled()
    expect(client.deleteTool).not.toHaveBeenCalled()
    expect(record.provisioningStartedAt ?? null).toBeNull()

    const fresh = await provisionToolsCommand.execute({ id: BINDING_ID, dryRun: true }, makeCtx(client, store, staleRequest(updatedAt)))
    expect(fresh.dryRun).toBe(true)
  })
})
