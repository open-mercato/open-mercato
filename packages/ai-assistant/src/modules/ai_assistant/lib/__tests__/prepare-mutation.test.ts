// The real tool-execute path lives in `tool-executor` and expects a bootstrapped
// DI container. In this unit test we only care that the adapted wrapper
// invokes the tool's registered `handler` — so stub both
// `createRequestContainer` and `tool-executor.executeTool` so the handler is
// called directly with the test's mock context. Must be declared before any
// import that pulls in `agent-tools.ts`.
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    resolve: () => null,
  })),
}))

jest.mock('../tool-executor', () => ({
  executeTool: jest.fn(async (name: string, args: unknown, ctx: any) => {
    const { toolRegistry: registry } = await import('../tool-registry')
    const tool = registry.getTool(name)
    if (!tool) {
      return { success: false, error: `Tool "${name}" not found` }
    }
    try {
      const result = await tool.handler(args as never, ctx)
      return { success: true, result }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return { success: false, error: message }
    }
  }),
}))

jest.mock('../tool-loader', () => ({
  ensureModuleToolsLoaded: async () => undefined,
}))

import { z } from 'zod'
import type { AwilixContainer } from 'awilix'
import {
  AiMutationPreparationError,
  computeMutationIdempotencyKey,
  prepareMutation,
} from '../prepare-mutation'
import { resolveAiAgentTools } from '../agent-tools'
import { AiPendingActionRepository } from '../../data/repositories/AiPendingActionRepository'
import type { AiAgentDefinition } from '../ai-agent-definition'
import type { AiToolDefinition } from '../types'
import {
  resetAgentRegistryForTests,
  seedAgentRegistryForTests,
} from '../agent-registry'
import { registerMcpTool, toolRegistry } from '../tool-registry'
import type {
  AiPendingActionStatus,
  AiPendingActionQueueMode,
} from '../pending-action-types'

jest.mock('@open-mercato/shared/lib/logger', () => {
  const mocked = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    child: jest.fn(),
  }
  mocked.child.mockImplementation(() => mocked)
  return { createLogger: jest.fn(() => mocked) }
})

const testLogger = jest
  .requireMock('@open-mercato/shared/lib/logger')
  .createLogger('test') as Record<'debug' | 'info' | 'warn' | 'error', jest.Mock>


type Row = {
  id: string
  tenantId: string
  organizationId: string | null
  agentId: string
  toolName: string
  conversationId: string | null
  targetEntityType: string | null
  targetRecordId: string | null
  normalizedInput: Record<string, unknown>
  fieldDiff: Array<{ field: string; before: unknown; after: unknown }>
  records: Array<Record<string, unknown>> | null
  failedRecords: Array<Record<string, unknown>> | null
  sideEffectsSummary: string | null
  recordVersion: string | null
  attachmentIds: string[]
  idempotencyKey: string
  createdByUserId: string
  status: AiPendingActionStatus
  queueMode: AiPendingActionQueueMode
  executionResult: Record<string, unknown> | null
  createdAt: Date
  expiresAt: Date
  resolvedAt: Date | null
  resolvedByUserId: string | null
  channel: string
  apiKeyId: string | null
  correlationId: string | null
}

let idCounter = 0

function rowMatchesWhere(row: Row, where: any): boolean {
  if (!where) return true
  if (where.id && row.id !== where.id) return false
  if (where.tenantId && row.tenantId !== where.tenantId) return false
  if ('organizationId' in where) {
    const expected = where.organizationId ?? null
    if ((row.organizationId ?? null) !== expected) return false
  }
  if (where.idempotencyKey && row.idempotencyKey !== where.idempotencyKey) {
    return false
  }
  if (where.status && row.status !== where.status) return false
  return true
}

function mockEm() {
  const store: Row[] = []

  const find = async (_entity: unknown, where: any, options?: any): Promise<Row[]> => {
    let rows = store.filter((row) => rowMatchesWhere(row, where))
    if (options?.orderBy?.createdAt === 'desc') {
      rows = [...rows].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
    }
    if (typeof options?.limit === 'number') rows = rows.slice(0, options.limit)
    return rows
  }

  const em: any = {
    find,
    findOne: async (_entity: unknown, where: any, options?: any) => {
      const rows = await find(_entity, where, options)
      return rows[0] ?? null
    },
    create: (_entity: unknown, data: any) => {
      idCounter += 1
      const row: Row = {
        id: `row-${idCounter}`,
        tenantId: data.tenantId,
        organizationId: data.organizationId ?? null,
        agentId: data.agentId,
        toolName: data.toolName,
        conversationId: data.conversationId ?? null,
        targetEntityType: data.targetEntityType ?? null,
        targetRecordId: data.targetRecordId ?? null,
        normalizedInput: data.normalizedInput ?? {},
        fieldDiff: Array.isArray(data.fieldDiff) ? data.fieldDiff : [],
        records: data.records ?? null,
        failedRecords: data.failedRecords ?? null,
        sideEffectsSummary: data.sideEffectsSummary ?? null,
        recordVersion: data.recordVersion ?? null,
        attachmentIds: Array.isArray(data.attachmentIds) ? data.attachmentIds : [],
        idempotencyKey: data.idempotencyKey,
        createdByUserId: data.createdByUserId,
        status: (data.status ?? 'pending') as AiPendingActionStatus,
        queueMode: (data.queueMode ?? 'inline') as AiPendingActionQueueMode,
        executionResult: data.executionResult ?? null,
        createdAt: data.createdAt instanceof Date ? data.createdAt : new Date(),
        expiresAt: data.expiresAt instanceof Date ? data.expiresAt : new Date(),
        resolvedAt: data.resolvedAt ?? null,
        resolvedByUserId: data.resolvedByUserId ?? null,
        channel: data.channel ?? 'agent',
        apiKeyId: data.apiKeyId ?? null,
        correlationId: data.correlationId ?? null,
      }
      return row
    },
    persist: (row: Row) => {
      em.__pendingPersist = row
      return em
    },
    flush: async () => {
      if (em.__pendingPersist) {
        const row = em.__pendingPersist as Row
        const idx = store.findIndex((candidate) => candidate.id === row.id)
        if (idx >= 0) store[idx] = row
        else store.push(row)
        em.__pendingPersist = null
      }
    },
    transactional: async (fn: (tx: any) => Promise<unknown>) => fn(em),
    __pendingPersist: null as Row | null,
    __store: store,
  }

  return em
}

function makeContainer(em: any): AwilixContainer {
  return {
    resolve: (name: string) => {
      if (name === 'em') return em
      throw new Error(`unknown dependency ${name}`)
    },
  } as unknown as AwilixContainer
}

function makeAgent(
  overrides: Partial<AiAgentDefinition> & Pick<AiAgentDefinition, 'id'>,
): AiAgentDefinition {
  return {
    moduleId: 'catalog',
    label: `${overrides.id} label`,
    description: `${overrides.id} description`,
    systemPrompt: 'You are a test agent.',
    allowedTools: [],
    readOnly: false,
    mutationPolicy: 'confirm-required',
    ...overrides,
  }
}

function makeTool(
  overrides: Partial<AiToolDefinition> & Pick<AiToolDefinition, 'name'>,
): AiToolDefinition {
  return {
    description: `${overrides.name} description`,
    inputSchema: z.object({}).passthrough(),
    handler: async () => ({ ok: true }),
    ...overrides,
  }
}

const baseCtx = {
  tenantId: 't-alpha',
  organizationId: 'org-alpha',
  userId: 'u-1',
  features: ['*'],
  isSuperAdmin: true,
}

const ownerCtx = { ...baseCtx, userId: '00000000-0000-4000-8000-000000000001' }

describe('prepareMutation', () => {
  beforeEach(() => {
    idCounter = 0
  })

  it('computeMutationIdempotencyKey is stable under object key reordering', () => {
    const a = computeMutationIdempotencyKey({
      tenantId: 't-alpha',
      organizationId: 'org-alpha',
      agentId: 'catalog.merch',
      conversationId: 'conv-1',
      toolName: 'catalog.products.update',
      normalizedInput: { productId: 'p-1', patch: { name: 'new', sku: 'sku-1' } },
    })
    const b = computeMutationIdempotencyKey({
      tenantId: 't-alpha',
      organizationId: 'org-alpha',
      agentId: 'catalog.merch',
      conversationId: 'conv-1',
      toolName: 'catalog.products.update',
      normalizedInput: { patch: { sku: 'sku-1', name: 'new' }, productId: 'p-1' },
    })
    expect(a).toBe(b)
    expect(a).toHaveLength(64)
  })

  it('computeMutationIdempotencyKey separates identical proposals made by different users', () => {
    const shared = {
      tenantId: 't-alpha',
      organizationId: 'org-alpha',
      agentId: 'catalog.merch',
      conversationId: 'conv-shared',
      toolName: 'catalog.products.update',
      normalizedInput: { productId: 'p-1', patch: { name: 'new' } },
    }
    const legacy = computeMutationIdempotencyKey(shared)
    const userOne = computeMutationIdempotencyKey({ ...shared, userId: 'u-1' })
    const userTwo = computeMutationIdempotencyKey({ ...shared, userId: 'u-2' })
    expect(userOne).not.toBe(userTwo)
    expect(userOne).not.toBe(legacy)
    expect(legacy).toBe('c73137f41fa5cebcde57f785ed225f1ee5410f51d169b825f509295eb41bd3af')
  })

  it('hands the key principal to the preview loader and drops a verified user that comes without a key', async () => {
    const seen: Array<Record<string, unknown>> = []
    const tool = makeTool({
      name: 'catalog.products.update',
      isMutation: true,
      loadBeforeRecord: async (_input: unknown, ctx: Record<string, unknown>) => {
        seen.push({ ...ctx })
        return { recordId: 'p-1', entityType: 'catalog.product', recordVersion: 'v-1', before: { name: 'old' } }
      },
    })
    const input = {
      agent: makeAgent({ id: 'catalog.merch' }),
      tool,
      toolCallArgs: { productId: 'p-1', patch: { name: 'new' } },
    }

    await prepareMutation(
      { ...input, conversationId: 'conv-key' },
      { ...baseCtx, principalApiKeyId: 'session-key-1', apiKeyUserId: 'session-user-1', container: makeContainer(mockEm()) },
    )
    await prepareMutation(
      { ...input, conversationId: 'conv-user' },
      { ...baseCtx, apiKeyUserId: 'session-user-1', container: makeContainer(mockEm()) },
    )

    expect(seen[0]).toMatchObject({ principalApiKeyId: 'session-key-1', apiKeyUserId: 'session-user-1' })
    expect(seen[1]).not.toHaveProperty('principalApiKeyId')
    expect(seen[1]).not.toHaveProperty('apiKeyUserId')
  })

  it('single-record happy path: emits mutation-preview-card with pendingActionId and a computed fieldDiff', async () => {
    const em = mockEm()
    const container = makeContainer(em)
    const tool = makeTool({
      name: 'catalog.products.update',
      isMutation: true,
      loadBeforeRecord: async () => ({
        recordId: 'p-1',
        entityType: 'catalog.product',
        recordVersion: 'v-1',
        before: { name: 'old', sku: 'sku-1' },
      }),
    })
    const agent = makeAgent({ id: 'catalog.merch' })

    const { uiPart, pendingAction } = await prepareMutation(
      {
        agent,
        tool,
        toolCallArgs: { productId: 'p-1', patch: { name: 'new', sku: 'sku-1' } },
        conversationId: 'conv-1',
      },
      { ...baseCtx, container },
    )

    expect(uiPart.componentId).toBe('mutation-preview-card')
    expect(uiPart.props.pendingActionId).toBe(pendingAction.id)
    expect(uiPart.props.toolName).toBe('catalog.products.update')
    expect(uiPart.props.operation).toBe('update')
    expect(uiPart.props.targetEntityType).toBe('catalog.product')
    expect(uiPart.props.targetRecordId).toBe('p-1')
    expect(uiPart.props.fieldDiff).toEqual([
      { field: 'name', before: 'old', after: 'new' },
    ])
    expect(pendingAction.targetEntityType).toBe('catalog.product')
    expect(pendingAction.targetRecordId).toBe('p-1')
    expect(pendingAction.recordVersion).toBe('v-1')
    expect(pendingAction.tenantId).toBe('t-alpha')
    expect(pendingAction.organizationId).toBe('org-alpha')
  })

  it('mints a separate pending row per user for the same call in a shared conversation', async () => {
    const em = mockEm()
    const container = makeContainer(em)
    const tool = makeTool({
      name: 'catalog.products.update',
      isMutation: true,
      loadBeforeRecord: async () => ({
        recordId: 'p-1',
        entityType: 'catalog.product',
        recordVersion: 'v-1',
        before: { name: 'old' },
      }),
    })
    const agent = makeAgent({ id: 'catalog.merch' })
    const input = {
      agent,
      tool,
      toolCallArgs: { productId: 'p-1', patch: { name: 'new' } },
      conversationId: 'conv-shared',
    }

    const first = await prepareMutation(input, { ...baseCtx, container, userId: 'u-1' })
    const second = await prepareMutation(input, { ...baseCtx, container, userId: 'u-2' })

    expect(second.pendingAction.id).not.toBe(first.pendingAction.id)
    expect(first.pendingAction.createdByUserId).toBe('u-1')
    expect(second.pendingAction.createdByUserId).toBe('u-2')
  })

  it('creates a fresh same-input preview after cancelling the obsolete proposal', async () => {
    const context = { ...baseCtx, userId: 'd076ab2a-2d57-49f0-9e53-061d925be46a' }
    const em = mockEm()
    const container = makeContainer(em)
    const input = {
      agent: makeAgent({ id: 'catalog.merch' }),
      tool: makeTool({
        name: 'catalog.products.update',
        isMutation: true,
        inputSchema: z.object({ title: z.string().transform((title) => `${title}!`) }),
        loadBeforeRecord: async () => ({
          recordId: 'p-1', entityType: 'catalog.product', recordVersion: 'v-1', before: { title: 'Old' },
        }),
      }),
      toolCallArgs: { title: 'New' },
    }
    const original = await prepareMutation(input, { ...context, container })
    const duplicate = await prepareMutation(input, { ...context, container })
    expect(duplicate.pendingAction.id).toBe(original.pendingAction.id)

    input.tool.inputSchema = z.object({ title: z.string().transform((title) => `${title}!!`) })
    await new AiPendingActionRepository(em).setStatus(original.pendingAction.id, 'cancelled', context)
    const replacement = await prepareMutation(input, { ...context, container })

    expect(replacement.reused).toBe(false)
    expect(replacement.pendingAction.id).not.toBe(original.pendingAction.id)
    expect(replacement.uiPart.props.fieldDiff).toEqual([{ field: 'title', before: 'Old', after: 'New!!' }])
    expect(original.pendingAction.status).toBe('cancelled')
  })

  it('previews parsed fields while retaining the staged input and idempotency key', async () => {
    const container = makeContainer(mockEm())
    const loadBeforeRecord = jest.fn().mockResolvedValue({
      recordId: 'p-1',
      entityType: 'catalog.product',
      recordVersion: 'v-1',
      before: { title: 'Old', unit: 'kg' },
    })
    const tool = makeTool({
      name: 'catalog.products.update',
      isMutation: true,
      inputSchema: z.object({
        productId: z.string(),
        patch: z.object({
          title: z.string().transform((title) => `${title}!`),
          unit: z.string().default('g'),
        }),
      }),
      loadBeforeRecord,
    })
    const agent = makeAgent({ id: 'catalog.merch' })
    const toolCallArgs = { productId: 'p-1', patch: { title: 'New' } }
    const input = { agent, tool, toolCallArgs }

    const { pendingAction, uiPart } = await prepareMutation(input, { ...baseCtx, container })
    const repeated = await prepareMutation(input, { ...baseCtx, container })

    expect(loadBeforeRecord).toHaveBeenCalledWith(
      { productId: 'p-1', patch: { title: 'New' } },
      expect.anything(),
    )
    expect(uiPart.props.fieldDiff).toEqual([
      { field: 'title', before: 'Old', after: 'New!' },
      { field: 'unit', before: 'kg', after: 'g' },
    ])
    expect(pendingAction.normalizedInput).toEqual(toolCallArgs)
    expect(pendingAction.idempotencyKey).toBe(computeMutationIdempotencyKey({
      tenantId: baseCtx.tenantId,
      organizationId: baseCtx.organizationId,
      userId: baseCtx.userId,
      agentId: agent.id,
      conversationId: null,
      toolName: tool.name,
      normalizedInput: toolCallArgs,
    }))
    expect(repeated.reused).toBe(true)
    expect(repeated.pendingAction.id).toBe(pendingAction.id)
    expect(repeated.uiPart.props).toEqual(uiPart.props)
  })

  it('fallback patch from flat args: untouched snapshot fields and envelope keys do not surface as cleared (regression #7349)', async () => {
    const em = mockEm()
    const container = makeContainer(em)
    const tool = makeTool({
      name: 'catalog.update_product',
      isMutation: true,
      loadBeforeRecord: async () => ({
        recordId: 'p-1',
        entityType: 'catalog.product',
        recordVersion: 'v-1',
        before: {
          title: 'Old title',
          subtitle: null,
          description: 'Old description',
          sku: 'SKU-1',
          handle: null,
          isActive: true,
          primaryCurrencyCode: null,
        },
      }),
    })
    const agent = makeAgent({ id: 'catalog.merch' })

    const { uiPart } = await prepareMutation(
      {
        agent,
        tool,
        toolCallArgs: { productId: 'p-1', title: 'New title' },
      },
      { ...baseCtx, container },
    )

    expect(uiPart.props.fieldDiff).toEqual([
      { field: 'title', before: 'Old title', after: 'New title' },
    ])
  })

  it.each([
    { productId: 'p-1', mediaId: 'm-1', price: 25, categoryId: 'category-2' },
    { productId: 'p-1', patch: { price: 25, categoryId: 'category-2' } },
  ])('previews patch fields absent from the single-record snapshot: %j', async (toolCallArgs) => {
    const tool = makeTool({
      name: 'catalog.update_product',
      isMutation: true,
      loadBeforeRecord: async () => ({
        recordId: 'p-1',
        entityType: 'catalog.product',
        recordVersion: 'v-1',
        before: { title: 'Unchanged title' },
      }),
    })
    const { uiPart } = await prepareMutation(
      { agent: makeAgent({ id: 'catalog.merch' }), tool, toolCallArgs },
      { ...baseCtx, container: makeContainer(mockEm()) },
    )

    expect(uiPart.props.fieldDiff).toEqual([
      { field: 'price', before: undefined, after: 25 },
      { field: 'categoryId', before: undefined, after: 'category-2' },
    ])
  })

  it.each([
    { recordId: 'p-1', price: 25, categoryId: 'category-2' },
    { id: 'p-1', patch: { price: 25, categoryId: 'category-2' } },
  ])('previews patch fields absent from the batch snapshot: %j', async (record) => {
    const tool = makeTool({
      name: 'catalog.bulk_update_products',
      isMutation: true,
      isBulk: true,
      loadBeforeRecords: async () => [{
        recordId: 'p-1',
        entityType: 'catalog.product',
        label: 'Widget',
        recordVersion: 'v-1',
        before: { title: 'Unchanged title' },
      }],
    })
    const { pendingAction } = await prepareMutation(
      {
        agent: makeAgent({ id: 'catalog.merch' }),
        tool,
        toolCallArgs: { records: [record] },
      },
      { ...baseCtx, container: makeContainer(mockEm()) },
    )

    expect(pendingAction.records?.[0].fieldDiff).toEqual([
      { field: 'price', before: undefined, after: 25 },
      { field: 'categoryId', before: undefined, after: 'category-2' },
    ])
  })

  it.each([
    { operation: 'update', commentId: 'c-1', body: 'new' },
    { operation: 'update', activityId: 'a-1', body: 'new' },
    { operation: 'create', personId: 'person-1', body: 'new' },
    { operation: 'create', companyId: 'company-1', body: 'new' },
  ])('keeps customers tool selectors out of fallback diffs: %j', async (toolCallArgs) => {
    const tool = makeTool({
      name: 'customers.manage_record_comment',
      isMutation: true,
      loadBeforeRecord: async () => ({
        recordId: 'c-1',
        entityType: 'customers.comment',
        recordVersion: 'v-1',
        operation: toolCallArgs.operation,
        before: { body: 'old', entityId: 'person-1', authorUserId: 'user-1' },
      }),
    })
    const { uiPart } = await prepareMutation(
      { agent: makeAgent({ id: 'customers.assistant' }), tool, toolCallArgs },
      { ...baseCtx, container: makeContainer(mockEm()) },
    )

    expect(uiPart.props.toolName).toBe('customers.manage_record_comment')
    expect(uiPart.props.operation).toBe(toolCallArgs.operation)
    expect(uiPart.props.targetEntityType).toBe('customers.comment')
    expect(uiPart.props.targetRecordId).toBe('c-1')
    expect(uiPart.props.fieldDiff).toEqual([{ field: 'body', before: 'old', after: 'new' }])
  })

  it.each([
    { label: 'fallback delete without explicit after', withAfter: false },
    { label: 'explicit null after map', withAfter: true },
  ])('delete previews list current record values as removed ($label)', async ({ withAfter }) => {
    const before = { body: 'Legacy note', entityId: 'person-1', authorUserId: 'user-1', emptyField: null }
    const tool = makeTool({
      name: 'customers.manage_record_comment',
      isMutation: true,
      loadBeforeRecord: async () => ({
        recordId: 'c-1',
        entityType: 'customers.comment',
        recordVersion: 'v-1',
        operation: 'delete',
        before,
        ...(withAfter
          ? { after: { body: null, entityId: null, authorUserId: null, emptyField: null } }
          : {}),
      }),
    })
    const { uiPart, pendingAction } = await prepareMutation(
      {
        agent: makeAgent({ id: 'customers.assistant' }),
        tool,
        toolCallArgs: { operation: 'delete', commentId: 'c-1' },
      },
      { ...baseCtx, container: makeContainer(mockEm()) },
    )

    expect(uiPart.props.toolName).toBe('customers.manage_record_comment')
    expect(uiPart.props.operation).toBe('delete')
    expect(uiPart.props.targetEntityType).toBe('customers.comment')
    expect(uiPart.props.targetRecordId).toBe('c-1')
    expect(uiPart.props.fieldDiff).toEqual([
      { field: 'body', before: 'Legacy note', after: null },
      { field: 'entityId', before: 'person-1', after: null },
      { field: 'authorUserId', before: 'user-1', after: null },
    ])
    expect(pendingAction.fieldDiff).toEqual(uiPart.props.fieldDiff)
  })

  it('batch fallback patch from flat args: untouched snapshot fields do not surface as cleared (regression #7349)', async () => {
    const em = mockEm()
    const container = makeContainer(em)
    const tool = makeTool({
      name: 'catalog.bulk_update_products',
      isMutation: true,
      isBulk: true,
      loadBeforeRecords: async () => [
        {
          recordId: 'p-1',
          entityType: 'catalog.product',
          label: 'Widget',
          recordVersion: 'v-1',
          before: {
            title: 'Old title',
            subtitle: null,
            description: 'Old description',
            sku: 'SKU-1',
          },
        },
      ],
    })
    const agent = makeAgent({ id: 'catalog.merch' })

    const { pendingAction } = await prepareMutation(
      {
        agent,
        tool,
        toolCallArgs: {
          records: [{ recordId: 'p-1', title: 'New title' }],
        },
      },
      { ...baseCtx, container },
    )

    const records = pendingAction.records as Array<{
      fieldDiff: Array<{ field: string; before: unknown; after: unknown }>
    }>
    expect(records[0].fieldDiff).toEqual([
      { field: 'title', before: 'Old title', after: 'New title' },
    ])
  })

  it('uses resolver-provided after snapshots and display labels for operator previews', async () => {
    const em = mockEm()
    const container = makeContainer(em)
    const tool = makeTool({
      name: 'customers.update_deal_stage',
      isMutation: true,
      loadBeforeRecord: async () => ({
        recordId: 'deal-1',
        entityType: 'customers.deal',
        recordVersion: 'v-1',
        before: { pipelineStageId: 'stage-old' },
        after: { pipelineStageId: 'stage-new' },
        display: {
          fieldLabels: { pipelineStageId: 'Pipeline stage' },
          before: { pipelineStageId: 'Offering' },
          after: { pipelineStageId: 'Lost' },
        },
      }),
    })
    const agent = makeAgent({ id: 'customers.deal_analyzer' })

    const { uiPart, pendingAction } = await prepareMutation(
      {
        agent,
        tool,
        toolCallArgs: { dealId: 'deal-1', toPipelineStageId: 'stage-new' },
      },
      { ...baseCtx, container },
    )

    expect(uiPart.props.fieldDiff).toEqual([
      {
        field: 'pipelineStageId',
        fieldLabel: 'Pipeline stage',
        before: 'stage-old',
        after: 'stage-new',
        beforeDisplay: 'Offering',
        afterDisplay: 'Lost',
      },
    ])
    expect(pendingAction.fieldDiff).toEqual(uiPart.props.fieldDiff)
  })

  it('batch happy path: populates records[] with per-record diffs (fieldDiff stays []) when isBulk=true', async () => {
    const em = mockEm()
    const container = makeContainer(em)
    const tool = makeTool({
      name: 'catalog.products.bulk_update',
      isMutation: true,
      isBulk: true,
      loadBeforeRecords: async () => [
        {
          recordId: 'p-1',
          entityType: 'catalog.product',
          label: 'Widget',
          recordVersion: 'v-1',
          before: { name: 'old', sku: 'sku-1' },
        },
        {
          recordId: 'p-2',
          entityType: 'catalog.product',
          label: 'Gadget',
          recordVersion: 'v-2',
          before: { name: 'gadget-old', sku: 'sku-2' },
        },
      ],
    })
    const agent = makeAgent({ id: 'catalog.merch' })

    const { uiPart, pendingAction } = await prepareMutation(
      {
        agent,
        tool,
        toolCallArgs: {
          records: [
            { recordId: 'p-1', patch: { name: 'new-1' } },
            { recordId: 'p-2', patch: { name: 'new-2', sku: 'sku-2-new' } },
          ],
        },
      },
      { ...baseCtx, container },
    )

    expect(uiPart.componentId).toBe('mutation-preview-card')
    expect(uiPart.props.records).toBeDefined()
    expect(uiPart.props.fieldDiff).toBeUndefined()
    const records = pendingAction.records as Array<{
      recordId: string
      label: string
      fieldDiff: Array<{ field: string; before: unknown; after: unknown }>
    }>
    expect(records).toHaveLength(2)
    expect(records[0].recordId).toBe('p-1')
    expect(records[0].label).toBe('Widget')
    expect(records[0].fieldDiff).toEqual([
      { field: 'name', before: 'old', after: 'new-1' },
    ])
    expect(records[1].fieldDiff).toEqual(
      expect.arrayContaining([
        { field: 'name', before: 'gadget-old', after: 'new-2' },
        { field: 'sku', before: 'sku-2', after: 'sku-2-new' },
      ]),
    )
    expect(pendingAction.fieldDiff).toEqual([])
  })

  it('refuses with empty_preview and creates no pending row when loadBeforeRecord is missing', async () => {
    const em = mockEm()
    const container = makeContainer(em)
    const warnSpy = testLogger.warn
    warnSpy.mockClear()
    const tool = makeTool({
      name: 'catalog.products.update',
      isMutation: true,
    })
    const agent = makeAgent({ id: 'catalog.merch' })

    await expect(
      prepareMutation(
        {
          agent,
          tool,
          toolCallArgs: { productId: 'p-1', patch: { name: 'new' } },
        },
        { ...baseCtx, container },
      ),
    ).rejects.toMatchObject({
      name: 'AiMutationPreparationError',
      code: 'empty_preview',
    })

    expect(em.__store).toHaveLength(0)
    expect(warnSpy).toHaveBeenCalled()
  })

  it('refuses with empty_preview when bulk loadBeforeRecords is missing or returns empty diffs', async () => {
    const em = mockEm()
    const container = makeContainer(em)
    const agent = makeAgent({ id: 'catalog.merch' })

    await expect(
      prepareMutation(
        {
          agent,
          tool: makeTool({ name: 'catalog.products.bulk_update', isMutation: true, isBulk: true }),
          toolCallArgs: { records: [{ recordId: 'p-1', patch: { name: 'new' } }] },
        },
        { ...baseCtx, container },
      ),
    ).rejects.toMatchObject({ code: 'empty_preview' })

    await expect(
      prepareMutation(
        {
          agent,
          tool: makeTool({
            name: 'catalog.products.bulk_update',
            isMutation: true,
            isBulk: true,
            loadBeforeRecords: async () => [{
              recordId: 'p-1',
              entityType: 'catalog.product',
              label: 'Widget',
              recordVersion: 'v-1',
              before: { name: 'same' },
            }],
          }),
          toolCallArgs: { records: [{ recordId: 'p-1', patch: { name: 'same' } }] },
        },
        { ...baseCtx, container },
      ),
    ).rejects.toMatchObject({ code: 'empty_preview' })

    expect(em.__store).toHaveLength(0)
  })

  it.each([
    {
      label: 'resolver returns null',
      loadBeforeRecord: async () => null,
      toolCallArgs: { productId: 'p-1', patch: { name: 'new' } },
    },
    {
      label: 'update produces no field changes',
      loadBeforeRecord: async () => ({
        recordId: 'p-1',
        entityType: 'catalog.product',
        recordVersion: 'v-1',
        before: { name: 'same' },
      }),
      toolCallArgs: { productId: 'p-1', patch: { name: 'same' } },
    },
    {
      label: 'delete before snapshot has only empty fields',
      loadBeforeRecord: async () => ({
        recordId: 'c-1',
        entityType: 'customers.comment',
        recordVersion: 'v-1',
        operation: 'delete',
        before: { body: null },
      }),
      toolCallArgs: { operation: 'delete', commentId: 'c-1' },
    },
  ])('refuses with empty_preview without persisting when $label', async ({ loadBeforeRecord, toolCallArgs }) => {
    const em = mockEm()
    const container = makeContainer(em)
    const tool = makeTool({
      name: 'catalog.products.update',
      isMutation: true,
      loadBeforeRecord,
    })

    await expect(
      prepareMutation(
        { agent: makeAgent({ id: 'catalog.merch' }), tool, toolCallArgs },
        { ...baseCtx, container },
      ),
    ).rejects.toMatchObject({
      name: 'AiMutationPreparationError',
      code: 'empty_preview',
    })
    expect(em.__store).toHaveLength(0)
  })

  it('fails closed with read_only_agent when effective mutationPolicy is read-only', async () => {
    const em = mockEm()
    const container = makeContainer(em)
    const tool = makeTool({ name: 'catalog.products.update', isMutation: true })
    const agent = makeAgent({
      id: 'catalog.merch',
      readOnly: true,
      mutationPolicy: 'read-only',
    })

    await expect(
      prepareMutation(
        {
          agent,
          tool,
          toolCallArgs: { productId: 'p-1' },
        },
        { ...baseCtx, container },
      ),
    ).rejects.toMatchObject({
      name: 'AiMutationPreparationError',
      code: 'read_only_agent',
    })
  })

  it('fails closed with not_a_mutation_tool when the tool is not marked isMutation', async () => {
    const em = mockEm()
    const container = makeContainer(em)
    const tool = makeTool({ name: 'catalog.products.list' })
    const agent = makeAgent({ id: 'catalog.merch' })

    await expect(
      prepareMutation(
        { agent, tool, toolCallArgs: {} },
        { ...baseCtx, container },
      ),
    ).rejects.toBeInstanceOf(AiMutationPreparationError)
    await expect(
      prepareMutation(
        { agent, tool, toolCallArgs: {} },
        { ...baseCtx, container },
      ),
    ).rejects.toMatchObject({ code: 'not_a_mutation_tool' })
  })

  it('is idempotent: same (agent, tool, args, conversationId) returns the same pendingActionId', async () => {
    const em = mockEm()
    const container = makeContainer(em)
    const tool = makeTool({
      name: 'catalog.products.update',
      isMutation: true,
      loadBeforeRecord: async () => ({
        recordId: 'p-1',
        entityType: 'catalog.product',
        recordVersion: 'v-1',
        before: { name: 'old' },
      }),
    })
    const agent = makeAgent({ id: 'catalog.merch' })
    const args = { productId: 'p-1', patch: { name: 'new' } }

    const first = await prepareMutation(
      { agent, tool, toolCallArgs: args, conversationId: 'conv-1' },
      { ...baseCtx, container },
    )
    const second = await prepareMutation(
      { agent, tool, toolCallArgs: args, conversationId: 'conv-1' },
      { ...baseCtx, container },
    )
    expect(second.pendingAction.id).toBe(first.pendingAction.id)
    expect(em.__store.length).toBe(1)
  })

  it('reuses an approval when patch keys are reordered', async () => {
    const container = makeContainer(mockEm())
    const tool = makeTool({
      name: 'catalog.update_product',
      isMutation: true,
      loadBeforeRecord: async () => ({
        recordId: 'p-1',
        entityType: 'catalog.product',
        recordVersion: 'v-1',
        before: { title: 'Old title', sku: 'OLD' },
      }),
    })
    const agent = makeAgent({ id: 'catalog.merch' })
    const first = await prepareMutation({
      agent, tool, toolCallArgs: { productId: 'p-1', patch: { title: 'New title', sku: 'NEW' } },
    }, { ...baseCtx, container })
    const second = await prepareMutation({
      agent, tool, toolCallArgs: { productId: 'p-1', patch: { sku: 'NEW', title: 'New title' } },
    }, { ...baseCtx, container })
    expect(second.pendingAction.id).toBe(first.pendingAction.id)
  })

  it.each([false, true])('creates a fresh approval after the record changes (bulk=%s)', async (isBulk) => {
    const em = mockEm()
    const container = makeContainer(em)
    let recordVersion = 'v-1'
    let title = 'Bug Alpha'
    const tool = makeTool({
      name: isBulk ? 'catalog.bulk_update_products' : 'catalog.update_product',
      isMutation: true,
      isBulk,
      loadBeforeRecord: async () => {
        const record = {
          recordId: 'p-1',
          entityType: 'catalog.product',
          recordVersion,
          before: { title },
        }
        return record
      },
      loadBeforeRecords: async () => [{
        recordId: 'p-1',
        entityType: 'catalog.product',
        label: title,
        recordVersion,
        before: { title },
      }],
    })
    const agent = makeAgent({ id: 'catalog.merch' })
    const patch = { title: 'Bug Alpha SINGLE' }
    const toolCallArgs = isBulk
      ? { records: [{ recordId: 'p-1', patch }] }
      : { productId: 'p-1', patch }
    const input = { agent, tool, toolCallArgs }
    const ctx = { ...baseCtx, container }
    const first = await prepareMutation(input, ctx)
    const originalKey = first.pendingAction.idempotencyKey

    recordVersion = 'v-2'
    title = 'Bug Alpha MANUAL'
    const second = await prepareMutation(input, ctx)
    const retry = await prepareMutation(input, ctx)

    expect(second.pendingAction.id).not.toBe(first.pendingAction.id)
    expect(second.pendingAction.idempotencyKey).toBe(originalKey)
    expect(first.pendingAction.idempotencyKey).toBe(`${originalKey}:superseded:${first.pendingAction.id}`)
    expect(second.pendingAction.normalizedInput).toEqual(toolCallArgs)
    const diff = isBulk ? second.pendingAction.records?.[0].fieldDiff : second.pendingAction.fieldDiff
    expect(diff).toEqual([{ field: 'title', before: 'Bug Alpha MANUAL', after: 'Bug Alpha SINGLE' }])
    expect(isBulk ? second.pendingAction.records?.[0].recordVersion : second.pendingAction.recordVersion).toBe('v-2')
    expect(retry.pendingAction.id).toBe(second.pendingAction.id)
    expect(em.__store).toHaveLength(2)
    // The superseded approval is no longer executable: its id can never be
    // confirmed after the replacement took over the idempotency key.
    expect(first.pendingAction.status).toBe('cancelled')
    const firstRow = em.__store.find((row) => row.id === first.pendingAction.id)
    expect(firstRow?.status).toBe('cancelled')
  })

  it.each([
    { isBulk: false, status: 'confirmed' },
    { isBulk: true, status: 'confirmed' },
    { isBulk: false, status: 'executing' },
    { isBulk: true, status: 'executing' },
  ] as const)('reuses $status mutations after the preview changes (bulk=$isBulk)', async ({ isBulk, status }) => {
    const em = mockEm()
    const container = makeContainer(em)
    let recordVersion = 'v-1'
    let title = 'Old title'
    const loadRecord = () => ({
      recordId: 'p-1',
      entityType: 'catalog.product',
      recordVersion,
      before: { title },
    })
    const tool = makeTool({
      name: isBulk ? 'catalog.bulk_update_products' : 'catalog.update_product',
      isMutation: true,
      isBulk,
      loadBeforeRecord: async () => loadRecord(),
      loadBeforeRecords: async () => [{ ...loadRecord(), label: title }],
    })
    const agent = makeAgent({ id: 'catalog.merch' })
    const patch = { title: 'New title' }
    const toolCallArgs = isBulk
      ? { records: [{ recordId: 'p-1', patch }] }
      : { productId: 'p-1', patch }
    const input = { agent, tool, toolCallArgs, conversationId: 'conv-1' }
    const ctx = { ...ownerCtx, container }
    const first = await prepareMutation(input, ctx)
    const repo = new AiPendingActionRepository(em)
    await repo.setStatus(first.pendingAction.id, 'confirmed', ownerCtx, {
      executionResult: status === 'confirmed' ? { recordId: 'p-1' } : null,
    })
    if (status === 'executing') {
      await repo.setStatus(first.pendingAction.id, 'executing', ownerCtx)
    }

    recordVersion = 'v-2'
    title = 'New title'
    const second = await prepareMutation(input, ctx)

    expect(second.reused).toBe(true)
    expect(second.pendingAction.id).toBe(first.pendingAction.id)
    expect(second.pendingAction.status).toBe(status)
    expect(second.pendingAction.executionResult).toEqual(status === 'confirmed' ? { recordId: 'p-1' } : null)
    expect(em.__store).toHaveLength(1)
  })

  it('enforces tenant scoping: persisted row carries ctx.tenantId + ctx.organizationId', async () => {
    const em = mockEm()
    const container = makeContainer(em)
    const tool = makeTool({
      name: 'catalog.products.update',
      isMutation: true,
      loadBeforeRecord: async () => ({
        recordId: 'p-1',
        entityType: 'catalog.product',
        recordVersion: null,
        before: { name: 'old' },
      }),
    })
    const agent = makeAgent({ id: 'catalog.merch' })

    const { pendingAction } = await prepareMutation(
      { agent, tool, toolCallArgs: { productId: 'p-1', patch: { name: 'new' } } },
      {
        tenantId: 't-beta',
        organizationId: 'org-beta',
        userId: 'u-2',
        features: ['*'],
        isSuperAdmin: false,
        container,
      },
    )
    expect(pendingAction.tenantId).toBe('t-beta')
    expect(pendingAction.organizationId).toBe('org-beta')
    expect(pendingAction.createdByUserId).toBe('u-2')
  })

  it('passes attachmentIds through from toolCallArgs into the pending action row', async () => {
    const em = mockEm()
    const container = makeContainer(em)
    const tool = makeTool({
      name: 'catalog.products.update',
      isMutation: true,
      loadBeforeRecord: async () => ({
        recordId: 'p-1',
        entityType: 'catalog.product',
        recordVersion: null,
        before: { name: 'old' },
      }),
    })
    const agent = makeAgent({ id: 'catalog.merch' })

    const { pendingAction } = await prepareMutation(
      {
        agent,
        tool,
        toolCallArgs: {
          productId: 'p-1',
          patch: { name: 'new' },
          attachmentIds: ['att-1', 'att-2'],
        },
      },
      { ...baseCtx, container },
    )
    expect(pendingAction.attachmentIds).toEqual(['att-1', 'att-2'])
  })

  it('stamps rows with the agent channel by default', async () => {
    const em = mockEm()
    const container = makeContainer(em)
    const tool = makeTool({
      name: 'catalog.products.update',
      isMutation: true,
      loadBeforeRecord: async () => ({
        recordId: 'p-1',
        entityType: 'catalog.product',
        recordVersion: 'v-1',
        before: { name: 'old' },
      }),
    })
    const agent = makeAgent({ id: 'catalog.merch' })

    const { pendingAction } = await prepareMutation(
      { agent, tool, toolCallArgs: { productId: 'p-1', patch: { name: 'new' } } },
      { ...baseCtx, container },
    )
    expect(pendingAction.channel).toBe('agent')
    expect(pendingAction.apiKeyId).toBeNull()
    expect(pendingAction.correlationId).toBeNull()
  })

  it('persists channel, apiKeyId and correlationId when supplied', async () => {
    const em = mockEm()
    const container = makeContainer(em)
    const tool = makeTool({
      name: 'catalog.products.update',
      isMutation: true,
      loadBeforeRecord: async () => ({
        recordId: 'p-1',
        entityType: 'catalog.product',
        recordVersion: 'v-1',
        before: { name: 'old' },
      }),
    })
    const agent = makeAgent({ id: 'catalog.merch' })

    const { pendingAction } = await prepareMutation(
      {
        agent,
        tool,
        toolCallArgs: { productId: 'p-1', patch: { name: 'new' } },
        channel: 'mcp',
        apiKeyId: 'key-1',
        correlationId: 'corr-1',
      },
      { ...baseCtx, container },
    )
    expect(pendingAction.channel).toBe('mcp')
    expect(pendingAction.apiKeyId).toBe('key-1')
    expect(pendingAction.correlationId).toBe('corr-1')
    expect(em.__store[0].channel).toBe('mcp')
  })
})

describe('resolveAiAgentTools mutation interception (Step 5.6)', () => {
  beforeEach(() => {
    resetAgentRegistryForTests()
    toolRegistry.clear()
  })

  afterAll(() => {
    resetAgentRegistryForTests()
    toolRegistry.clear()
  })

  it('replaces the mutation-tool handler with a wrapper that creates a pending action and enqueues a UI part (original handler NEVER invoked)', async () => {
    const em = mockEm()
    const container = makeContainer(em)
    const handlerSpy = jest.fn(async () => ({ shouldNeverRun: true }))
    const tool: AiToolDefinition = {
      name: 'catalog.products.update',
      description: 'update',
      inputSchema: z.object({}).passthrough(),
      handler: handlerSpy,
      isMutation: true,
      loadBeforeRecord: async () => ({
        recordId: 'p-1',
        entityType: 'catalog.product',
        recordVersion: null,
        before: { name: 'old' },
      }),
    }
    registerMcpTool(tool, { moduleId: 'catalog' })
    seedAgentRegistryForTests([
      makeAgent({
        id: 'catalog.merch',
        moduleId: 'catalog',
        allowedTools: ['catalog.products.update'],
        readOnly: false,
        mutationPolicy: 'confirm-required',
      }),
    ])

    const resolved = await resolveAiAgentTools({
      agentId: 'catalog.merch',
      authContext: {
        tenantId: 't-alpha',
        organizationId: 'org-alpha',
        userId: 'u-1',
        features: ['*'],
        isSuperAdmin: true,
      },
      container,
      conversationId: 'conv-1',
    })

    expect(Object.keys(resolved.tools)).toContain('catalog__products__update')
    const adapted = resolved.tools['catalog__products__update'] as unknown as {
      execute: (args: unknown) => Promise<unknown>
    }
    const outcome = await adapted.execute({ productId: 'p-1', patch: { name: 'new' } })
    expect(handlerSpy).not.toHaveBeenCalled()
    expect(em.__store).toHaveLength(1)
    expect(em.__store[0].status).toBe('pending')
    expect(resolved.uiPartQueue.size()).toBe(1)
    const drained = resolved.uiPartQueue.drain()
    expect(drained[0].componentId).toBe('mutation-preview-card')
    expect(String(outcome)).toMatch(/pending-confirmation/)
  })

  it('a reused confirmed row reports already-executed with executionResult, not pending-confirmation (issue #7550)', async () => {
    const em = mockEm()
    const container = makeContainer(em)
    const tool: AiToolDefinition = {
      name: 'catalog.products.update',
      description: 'update',
      inputSchema: z.object({}).passthrough(),
      handler: async () => ({ shouldNeverRun: true }),
      isMutation: true,
      loadBeforeRecord: async () => ({
        recordId: 'p-1',
        entityType: 'catalog.product',
        recordVersion: null,
        before: { name: 'old' },
      }),
    }
    registerMcpTool(tool, { moduleId: 'catalog' })
    seedAgentRegistryForTests([
      makeAgent({
        id: 'catalog.merch',
        allowedTools: ['catalog.products.update'],
      }),
    ])

    const resolved = await resolveAiAgentTools({
      agentId: 'catalog.merch',
      authContext: ownerCtx,
      container,
      conversationId: 'conv-1',
    })
    const adapted = resolved.tools['catalog__products__update'] as unknown as {
      execute: (args: unknown) => Promise<unknown>
    }

    const firstOutcome = await adapted.execute({ productId: 'p-1', patch: { name: 'new' } })
    expect(String(firstOutcome)).toMatch(/pending-confirmation/)
    expect(em.__store).toHaveLength(1)

    const repo = new AiPendingActionRepository(em)
    const pendingActionId = em.__store[0].id
    await repo.setStatus(pendingActionId, 'confirmed', ownerCtx, { resolvedByUserId: ownerCtx.userId })
    em.__store[0].executionResult = { recordId: 'p-1' }

    const secondOutcome = await adapted.execute({ productId: 'p-1', patch: { name: 'new' } })
    // No second row was inserted — the unique-index collision from #7550 is avoided.
    expect(em.__store).toHaveLength(1)
    expect(String(secondOutcome)).toMatch(/already-executed/)
    expect(String(secondOutcome)).not.toMatch(/pending-confirmation/)
    expect(String(secondOutcome)).toMatch(/"recordId": "p-1"/)
    // Issue #7774: tell the model explicitly that no approval card was shown and nothing awaits confirmation.
    const parsedSecond = JSON.parse(String(secondOutcome)) as Record<string, unknown>
    expect(parsedSecond.alreadyApplied).toBe(true)
    expect(parsedSecond.approvalCardShown).toBe(false)
    expect(parsedSecond.awaitingConfirmation).toBe(false)
    expect(String(parsedSecond.message)).toMatch(/No approval card was shown/i)
    expect(String(parsedSecond.message)).toMatch(/already applied/i)
    // Drain queue after initial call left it empty — no second approval card was enqueued.
    resolved.uiPartQueue.drain()
    await adapted.execute({ productId: 'p-1', patch: { name: 'new' } })
    expect(resolved.uiPartQueue.size()).toBe(0)
  })

  it('a reused executing row reports status=executing, not pending-confirmation (issue #7550)', async () => {
    const em = mockEm()
    const container = makeContainer(em)
    const tool: AiToolDefinition = {
      name: 'catalog.products.update',
      description: 'update',
      inputSchema: z.object({}).passthrough(),
      handler: async () => ({ shouldNeverRun: true }),
      isMutation: true,
      loadBeforeRecord: async () => ({
        recordId: 'p-1',
        entityType: 'catalog.product',
        recordVersion: null,
        before: { name: 'old' },
      }),
    }
    registerMcpTool(tool, { moduleId: 'catalog' })
    seedAgentRegistryForTests([
      makeAgent({
        id: 'catalog.merch',
        allowedTools: ['catalog.products.update'],
      }),
    ])

    const resolved = await resolveAiAgentTools({
      agentId: 'catalog.merch',
      authContext: ownerCtx,
      container,
      conversationId: 'conv-1',
    })
    const adapted = resolved.tools['catalog__products__update'] as unknown as {
      execute: (args: unknown) => Promise<unknown>
    }

    await adapted.execute({ productId: 'p-1', patch: { name: 'new' } })
    const repo = new AiPendingActionRepository(em)
    const pendingActionId = em.__store[0].id
    await repo.setStatus(pendingActionId, 'confirmed', ownerCtx, { resolvedByUserId: ownerCtx.userId })
    await repo.setStatus(pendingActionId, 'executing', ownerCtx)

    const secondOutcome = await adapted.execute({ productId: 'p-1', patch: { name: 'new' } })
    expect(em.__store).toHaveLength(1)
    expect(String(secondOutcome)).toMatch(/"status": "executing"/)
    expect(String(secondOutcome)).not.toMatch(/pending-confirmation/)
  })

  it('does NOT intercept non-mutation tools even when the agent is mutation-capable', async () => {
    const em = mockEm()
    const container = makeContainer(em)
    const handlerSpy = jest.fn(async () => ({ ok: true, items: [] }))
    const tool: AiToolDefinition = {
      name: 'catalog.products.list',
      description: 'list',
      inputSchema: z.object({}).passthrough(),
      handler: handlerSpy,
    }
    registerMcpTool(tool, { moduleId: 'catalog' })
    seedAgentRegistryForTests([
      makeAgent({
        id: 'catalog.merch',
        moduleId: 'catalog',
        allowedTools: ['catalog.products.list'],
        readOnly: false,
        mutationPolicy: 'confirm-required',
      }),
    ])

    const resolved = await resolveAiAgentTools({
      agentId: 'catalog.merch',
      authContext: {
        tenantId: 't-alpha',
        organizationId: 'org-alpha',
        userId: 'u-1',
        features: ['*'],
        isSuperAdmin: true,
      },
      container,
    })
    const adapted = resolved.tools['catalog__products__list'] as unknown as {
      execute: (args: unknown) => Promise<unknown>
    }
    await adapted.execute({})
    expect(handlerSpy).toHaveBeenCalledTimes(1)
    expect(em.__store).toHaveLength(0)
    expect(resolved.uiPartQueue.size()).toBe(0)
  })
})
