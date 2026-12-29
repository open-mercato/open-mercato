import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import type { RemoteAgent } from '../lib/client'
import { ElevenLabsAgentBinding } from '../data/entities'
import { createBindingCommand, deleteBindingCommand, toBindingSnapshot, updateBindingCommand } from '../commands/bindings'

const mockFindOne = jest.fn()
const mockNativeUpdate = jest.fn(async (..._args: unknown[]) => 1)
const mockRunWrite = jest.fn()
const mockEmitSideEffects = jest.fn(async () => undefined)
const mockLoadToolCandidates = jest.fn(async () => [{ name: 'customers.search' }])

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOne(...args),
}))

jest.mock('@open-mercato/shared/lib/commands/runCrudCommandWrite', () => ({
  runCrudCommandWrite: (...args: unknown[]) => mockRunWrite(...args),
}))

jest.mock('@open-mercato/shared/lib/commands/helpers', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/commands/helpers'),
  emitCrudSideEffects: (...args: unknown[]) => mockEmitSideEffects(...(args as [])),
  emitCrudUndoSideEffects: jest.fn(async () => undefined),
}))

jest.mock('@open-mercato/shared/lib/commands/flush', () => ({
  withAtomicFlush: async (_em: unknown, phases: Array<() => unknown>) => {
    for (const phase of phases) await phase()
  },
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback?: string, params?: Record<string, unknown>) =>
      (fallback ?? _key).replace(/\{(\w+)\}/g, (_match, name: string) => String(params?.[name] ?? '')),
  }),
}))

jest.mock('../lib/tool-candidates', () => ({
  loadToolCandidates: () => mockLoadToolCandidates(),
}))

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const BINDING_ID = '33333333-3333-4333-8333-333333333333'

const remoteAgent: RemoteAgent = {
  agent_id: 'agent_1',
  name: 'Support',
  version_id: 'v7',
  conversation_config: { conversation: { max_duration_seconds: 900 }, agent: { prompt: { prompt: 'x' } } },
  metadata: { updated_at_unix_secs: 1_765_000_000 },
} as RemoteAgent

const getAgent = jest.fn(async () => remoteAgent)

function makeCtx(): CommandRuntimeContext {
  const em: Record<string, unknown> = {
    fork: () => em,
    transactional: async (run: (tx: unknown) => unknown) => run(em),
    persist: jest.fn(),
    flush: jest.fn(async () => undefined),
    clear: jest.fn(),
    nativeUpdate: (...args: unknown[]) => mockNativeUpdate(...args),
  }
  const services: Record<string, unknown> = {
    em,
    dataEngine: {},
    elevenLabsClientFactory: async () => ({ getAgent }),
  }
  return {
    container: { resolve: (name: string) => services[name] } as unknown as CommandRuntimeContext['container'],
    auth: { sub: 'user-1', tenantId: TENANT, orgId: ORG } as CommandRuntimeContext['auth'],
    organizationScope: null,
    selectedOrganizationId: ORG,
    organizationIds: [ORG],
  }
}

function bindingRecord(overrides: Partial<ElevenLabsAgentBinding> = {}): ElevenLabsAgentBinding {
  const record = new ElevenLabsAgentBinding()
  Object.assign(record, {
    id: BINDING_ID,
    tenantId: TENANT,
    organizationId: ORG,
    key: 'support',
    routeKey: 'route',
    name: 'Support',
    aoAgentId: 'elevenlabs.voice_conversation',
    remoteAgentId: 'agent_1',
    remoteBranchId: null,
    channels: ['browser'],
    allowedTools: [],
    variableMapping: {},
    maxDurationSeconds: 600,
    ringTimeoutSeconds: 60,
    configSnapshot: { mirror: { maxDurationSeconds: 900 } },
    provisionedTools: {},
    isActive: true,
    createdAt: new Date('2026-12-01T00:00:00Z'),
    updatedAt: new Date('2026-12-01T00:00:00Z'),
    deletedAt: null,
    ...overrides,
  })
  return record
}

beforeEach(() => {
  jest.clearAllMocks()
  mockRunWrite.mockImplementation(async (opts: { phases: Array<(args: { em: unknown }) => unknown> }) => {
    const em = { persist: jest.fn(), getReference: (_entity: unknown, id: string) => bindingRecord({ id }) }
    for (const phase of opts.phases) await phase({ em })
    return {}
  })
})

describe('elevenlabs.binding.create', () => {
  it('snapshots the remote agent and generates a route key', async () => {
    const ctx = makeCtx()
    let persisted: ElevenLabsAgentBinding | null = null
    mockRunWrite.mockImplementation(async (opts: { phases: Array<(args: { em: unknown }) => unknown> }) => {
      const em = { persist: (record: ElevenLabsAgentBinding) => { persisted = record } }
      for (const phase of opts.phases) await phase({ em })
      return {}
    })
    await createBindingCommand.execute(
      {
        tenantId: TENANT,
        organizationId: ORG,
        key: 'support',
        name: 'Support',
        remoteAgentId: 'agent_1',
        allowedTools: ['customers.search', 'customers.search'],
      },
      ctx,
    )
    expect(getAgent).toHaveBeenCalledWith('agent_1', { branchId: null })
    expect(persisted).not.toBeNull()
    const record = persisted as unknown as ElevenLabsAgentBinding
    expect(record.routeKey).toMatch(/^[A-Za-z0-9_-]{32}$/)
    expect(record.allowedTools).toEqual(['customers.search'])
    expect(record.maxDurationSeconds).toBe(600)
    expect(record.snapshotVersionId).toBe('v7')
    expect(record.provisionedTools).toEqual({})
    expect(record.aoAgentId).toBe('elevenlabs.voice_conversation')
  })

  it('rejects tools that are not exposed to external runtimes', async () => {
    await expect(
      createBindingCommand.execute(
        { tenantId: TENANT, organizationId: ORG, key: 'support', name: 'S', remoteAgentId: 'agent_1', allowedTools: ['secret.tool'] },
        makeCtx(),
      ),
    ).rejects.toMatchObject({ status: 400 })
    expect(mockRunWrite).not.toHaveBeenCalled()
  })

  it('rejects a max duration above the remote agent limit', async () => {
    await expect(
      createBindingCommand.execute(
        { tenantId: TENANT, organizationId: ORG, key: 'support', name: 'S', remoteAgentId: 'agent_1', maxDurationSeconds: 1200 },
        makeCtx(),
      ),
    ).rejects.toMatchObject({ status: 400 })
  })

  it('refuses to write into another tenant', async () => {
    await expect(
      createBindingCommand.execute(
        { tenantId: '99999999-9999-4999-8999-999999999999', organizationId: ORG, key: 'support', name: 'S', remoteAgentId: 'agent_1' },
        makeCtx(),
      ),
    ).rejects.toBeDefined()
    expect(getAgent).not.toHaveBeenCalled()
  })

  it('maps duplicate keys to 409', async () => {
    mockRunWrite.mockRejectedValueOnce(Object.assign(new Error('duplicate key value violates unique constraint "elevenlabs_agent_bindings_key_unique"'), { code: '23505', constraint: 'elevenlabs_agent_bindings_key_unique' }))
    await expect(
      createBindingCommand.execute({ tenantId: TENANT, organizationId: ORG, key: 'support', name: 'S', remoteAgentId: 'agent_1' }, makeCtx()),
    ).rejects.toMatchObject({ status: 409 })
  })
})

describe('elevenlabs.binding.update', () => {
  it('updates settings without touching key or remote agent and emits side effects', async () => {
    const record = bindingRecord()
    mockFindOne.mockResolvedValue(record)
    await updateBindingCommand.execute({ id: BINDING_ID, name: 'Renamed', ringTimeoutSeconds: 30, writeSubjectNote: false }, makeCtx())
    expect(record.name).toBe('Renamed')
    expect(record.ringTimeoutSeconds).toBe(30)
    expect(record.writeSubjectNote).toBe(false)
    expect(record.key).toBe('support')
    expect(getAgent).not.toHaveBeenCalled()
    expect(mockEmitSideEffects).toHaveBeenCalledTimes(1)
  })

  it('refreshes the snapshot when the branch changes', async () => {
    const record = bindingRecord()
    mockFindOne.mockResolvedValue(record)
    await updateBindingCommand.execute({ id: BINDING_ID, remoteBranchId: 'branch_2' }, makeCtx())
    expect(getAgent).toHaveBeenCalledWith('agent_1', { branchId: 'branch_2' })
    expect(record.remoteBranchId).toBe('branch_2')
    expect(record.snapshotVersionId).toBe('v7')
  })

  it('enforces the snapshot max duration', async () => {
    mockFindOne.mockResolvedValue(bindingRecord())
    await expect(updateBindingCommand.execute({ id: BINDING_ID, maxDurationSeconds: 1000 }, makeCtx())).rejects.toMatchObject({ status: 400 })
  })

  it('returns 404 for a missing binding', async () => {
    mockFindOne.mockResolvedValue(null)
    await expect(updateBindingCommand.execute({ id: BINDING_ID, name: 'x' }, makeCtx())).rejects.toMatchObject({ status: 404 })
  })
})

describe('elevenlabs.binding.delete', () => {
  it('refuses to delete a provisioned binding', async () => {
    mockFindOne.mockResolvedValue(bindingRecord({ provisionedTools: { 'customers.search': 'tool_1' } }))
    await expect(deleteBindingCommand.execute({ id: BINDING_ID }, makeCtx())).rejects.toMatchObject({ status: 409 })
    expect(mockRunWrite).not.toHaveBeenCalled()
  })

  it('soft-deletes an unprovisioned binding under the provisioning lease and releases it', async () => {
    mockFindOne.mockResolvedValue(bindingRecord())
    await expect(deleteBindingCommand.execute({ id: BINDING_ID }, makeCtx())).resolves.toEqual({ bindingId: BINDING_ID })
    expect(mockRunWrite).toHaveBeenCalledWith(expect.objectContaining({ action: 'deleted' }))
    expect(mockNativeUpdate).toHaveBeenCalledTimes(2)
    const [, fenceWhere, fenceSet] = mockNativeUpdate.mock.calls[0] as [unknown, Record<string, unknown>, { provisioningStartedAt: Date }]
    expect(fenceWhere).toMatchObject({ id: BINDING_ID, deletedAt: null, tenantId: TENANT })
    expect(fenceSet.provisioningStartedAt).toBeInstanceOf(Date)
    expect(mockNativeUpdate.mock.calls[1]?.[1]).toEqual({
      id: BINDING_ID,
      tenantId: TENANT,
      organizationId: ORG,
      provisioningStartedAt: fenceSet.provisioningStartedAt,
    })
    expect(mockNativeUpdate.mock.calls[1]?.[2]).toEqual({ provisioningStartedAt: null })
  })

  it('refuses to delete while a provisioning run holds the binding', async () => {
    mockFindOne.mockResolvedValue(bindingRecord({ provisioningStartedAt: new Date() }))
    mockNativeUpdate.mockResolvedValueOnce(0)
    await expect(deleteBindingCommand.execute({ id: BINDING_ID }, makeCtx())).rejects.toMatchObject({
      status: 409,
      body: { code: 'provisioning_in_progress' },
    })
    expect(mockRunWrite).not.toHaveBeenCalled()
  })

  it('re-checks remote tools after taking the lease and releases it on refusal', async () => {
    mockFindOne
      .mockResolvedValueOnce(bindingRecord())
      .mockResolvedValueOnce(bindingRecord({ provisionedTools: { 'customers.search': 'tool_1' } }))
    await expect(deleteBindingCommand.execute({ id: BINDING_ID }, makeCtx())).rejects.toMatchObject({
      status: 409,
      body: { code: 'binding_provisioned' },
    })
    expect(mockRunWrite).not.toHaveBeenCalled()
    expect(mockNativeUpdate).toHaveBeenCalledTimes(2)
    expect(mockNativeUpdate.mock.calls[1]?.[2]).toEqual({ provisioningStartedAt: null })
  })
})

describe('elevenlabs.binding.create undo', () => {
  it('refuses to undo a create while a provisioning run holds the binding', async () => {
    const record = bindingRecord({ provisioningStartedAt: new Date() })
    mockFindOne.mockResolvedValue(record)
    const after = toBindingSnapshot(bindingRecord())
    await expect(
      createBindingCommand.undo?.({ logEntry: { payload: { undo: { after } } }, ctx: makeCtx() } as never),
    ).rejects.toMatchObject({ status: 409 })
    expect(record.deletedAt).toBeNull()
  })

  it('refuses to undo a create while remote tool removals are pending', async () => {
    const record = bindingRecord({ pendingToolRemovals: ['tool_1'] })
    mockFindOne.mockResolvedValue(record)
    const after = toBindingSnapshot(bindingRecord())
    await expect(
      createBindingCommand.undo?.({ logEntry: { payload: { undo: { after } } }, ctx: makeCtx() } as never),
    ).rejects.toMatchObject({ status: 409 })
    expect(record.deletedAt).toBeNull()
  })

  it('undoes an untouched create', async () => {
    const record = bindingRecord()
    mockFindOne.mockResolvedValue(record)
    const after = toBindingSnapshot(bindingRecord())
    await createBindingCommand.undo?.({ logEntry: { payload: { undo: { after } } }, ctx: makeCtx() } as never)
    expect(record.deletedAt).toBeInstanceOf(Date)
  })
})

describe('audit log', () => {
  it('stores the undo payload for create and declares the resource kind', async () => {
    const after = { id: BINDING_ID, tenantId: TENANT, organizationId: ORG }
    const log = await createBindingCommand.buildLog?.({
      input: {} as never,
      result: { bindingId: BINDING_ID },
      ctx: makeCtx(),
      snapshots: { after },
    } as never)
    expect(log).toMatchObject({ resourceKind: 'elevenlabs.binding', resourceId: BINDING_ID, payload: { undo: { after } } })
  })
})
