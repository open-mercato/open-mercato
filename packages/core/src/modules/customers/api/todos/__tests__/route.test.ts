import { CommandInterceptorError } from '@open-mercato/shared/lib/commands/errors'
import { CustomerInteraction, CustomerTodoLink } from '../../../data/entities'
import { DELETE, GET, POST, PUT } from '../route'

const ORG_ID = '123e4567-e89b-41d3-a456-426614174000'
const TENANT_ID = '123e4567-e89b-41d3-a456-426614174010'
const ENTITY_ID = '123e4567-e89b-41d3-a456-426614174011'
const LINK_ID = '123e4567-e89b-41d3-a456-426614174012'
const TODO_ID = '123e4567-e89b-41d3-a456-426614174013'

const mockCommandBus = {
  execute: jest.fn(),
}

const mockQueryEngine = {}

const mockContainer = {
  resolve: jest.fn((name: string) => {
    if (name === 'commandBus') return mockCommandBus
    if (name === 'queryEngine') return mockQueryEngine
    if (name === 'em') return mockEm
    throw new Error(`Unknown dependency: ${name}`)
  }),
}

const mockEm = {
  find: jest.fn(),
  findOne: jest.fn(),
}

const mockContext = {
  auth: {
    sub: 'user-1',
    tenantId: TENANT_ID,
    orgId: ORG_ID,
  },
  em: mockEm,
  organizationIds: [ORG_ID],
  selectedOrganizationId: ORG_ID,
  container: mockContainer,
  commandContext: {
    container: mockContainer,
    auth: {
      sub: 'user-1',
      tenantId: TENANT_ID,
      orgId: ORG_ID,
    },
    organizationScope: null,
    selectedOrganizationId: ORG_ID,
    organizationIds: [ORG_ID],
    request: undefined,
  },
}

jest.mock('../../../lib/interactionFeatureFlags', () => ({
  resolveCustomerInteractionFeatureFlags: jest.fn(),
}))

jest.mock('../../../lib/interactionRequestContext', () => ({
  resolveCustomersRequestContext: jest.fn(async () => mockContext),
}))

jest.mock('../../../lib/interactionReadModel', () => ({
  hydrateCanonicalInteractions: jest.fn(),
  loadCustomerSummaries: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (_key: string, fallback: string) => fallback,
  })),
}))

jest.mock('../../../lib/todoCompatibility', () => ({
  resolveLegacyTodoDetails: jest.fn(),
  mapLegacyTodoLinkToRow: jest.fn(),
  mapInteractionRecordToTodoRow: jest.fn(),
  normalizeTodoSearch: jest.fn((value: string | undefined) => {
    if (typeof value !== 'string') return null
    const trimmed = value.trim().toLowerCase()
    return trimmed.length > 0 ? trimmed : null
  }),
  sortTodoRows: jest.fn((rows: unknown[]) => rows),
  filterTodoRows: jest.fn((rows: unknown[]) => rows),
  paginateTodoRows: jest.fn((rows: unknown[], page: number, pageSize: number, exportAll: boolean) => ({
    items: rows,
    total: rows.length,
    page,
    pageSize: exportAll ? rows.length : pageSize,
    totalPages: 1,
  })),
  listLegacyTodoRows: jest.fn(),
  listCanonicalTodoRows: jest.fn(),
}))

describe('customers todos adapter route', () => {
  beforeEach(() => {
    jest.clearAllMocks()

    const { resolveCustomerInteractionFeatureFlags } = jest.requireMock('../../../lib/interactionFeatureFlags')
    resolveCustomerInteractionFeatureFlags.mockResolvedValue({
      unified: false,
      legacyAdapters: true,
      externalSync: false,
    })

    const {
      resolveLegacyTodoDetails,
      mapLegacyTodoLinkToRow,
      mapInteractionRecordToTodoRow,
      listLegacyTodoRows,
      listCanonicalTodoRows,
    } =
      jest.requireMock('../../../lib/todoCompatibility')
    resolveLegacyTodoDetails.mockResolvedValue(new Map())
    const legacyRow = {
      id: LINK_ID,
      todoId: TODO_ID,
      todoSource: 'example:todo',
      todoTitle: 'Legacy task',
      todoIsDone: false,
      todoPriority: null,
      todoSeverity: null,
      todoDescription: null,
      todoDueAt: null,
      todoCustomValues: null,
      todoOrganizationId: ORG_ID,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      createdAt: '2026-01-01T10:00:00.000Z',
      customer: {
        id: ENTITY_ID,
        displayName: 'Acme Corp',
        kind: 'company',
      },
    }
    const canonicalRow = {
      id: TODO_ID,
      todoId: TODO_ID,
      todoSource: 'customers:interaction',
      todoTitle: 'Canonical task',
      todoIsDone: false,
      todoPriority: null,
      todoSeverity: null,
      todoDescription: null,
      todoDueAt: null,
      todoCustomValues: null,
      todoOrganizationId: null,
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      createdAt: '2026-01-02T10:00:00.000Z',
      customer: {
        id: ENTITY_ID,
        displayName: 'Acme Corp',
        kind: 'company',
      },
    }
    mapLegacyTodoLinkToRow.mockImplementation(() => legacyRow)
    mapInteractionRecordToTodoRow.mockImplementation(() => canonicalRow)
    listLegacyTodoRows.mockResolvedValue([legacyRow])
    listCanonicalTodoRows.mockResolvedValue({
      items: [canonicalRow],
      bridgeIds: new Set([TODO_ID]),
      total: 1,
    })

    const { hydrateCanonicalInteractions, loadCustomerSummaries } =
      jest.requireMock('../../../lib/interactionReadModel')
    hydrateCanonicalInteractions.mockResolvedValue([
      {
        id: TODO_ID,
        entityId: ENTITY_ID,
        interactionType: 'task',
        title: 'Canonical task',
        status: 'planned',
        source: 'adapter:todo',
        organizationId: ORG_ID,
        tenantId: TENANT_ID,
        createdAt: '2026-01-02T10:00:00.000Z',
        updatedAt: '2026-01-02T10:00:00.000Z',
      },
    ])
    loadCustomerSummaries.mockResolvedValue(
      new Map([
        [
          ENTITY_ID,
          {
            id: ENTITY_ID,
            displayName: 'Acme Corp',
            kind: 'company',
          },
        ],
      ]),
    )
  })

  describe.each([false, true])('partial updates with unified=%s', (unified) => {
    beforeEach(() => {
      const { resolveCustomerInteractionFeatureFlags } = jest.requireMock('../../../lib/interactionFeatureFlags')
      resolveCustomerInteractionFeatureFlags.mockResolvedValue({ unified, legacyAdapters: true, externalSync: false })
      mockEm.findOne.mockResolvedValue({ id: TODO_ID })
      mockCommandBus.execute.mockResolvedValue({ ok: true })
    })

    async function updateTodo(patch: Record<string, unknown>) {
      const response = await PUT(new Request('http://localhost/api/customers/todos', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: TODO_ID, linkId: LINK_ID, ...patch }),
      }))
      expect(response.status).toBe(200)
      expect(response.headers.get('Deprecation')).toBe('true')
    }

    it.each([true, false])('changes only status when is_done=%s', async (isDone) => {
      await updateTodo({ is_done: isDone })

      expect(mockCommandBus.execute).toHaveBeenCalledWith('customers.interactions.update', {
        input: { id: TODO_ID, status: isDone ? 'done' : 'planned' },
        ctx: mockContext.commandContext,
      })
    })

    it.each([
      { customValues: { severity: 'urgent' }, scalarUpdates: {} },
      { customValues: { priority: 3 }, scalarUpdates: { priority: 3 } },
      { customValues: { description: 'Call before arrival' }, scalarUpdates: { body: 'Call before arrival' } },
      { customValues: { due_at: '2026-11-01T10:00:00.000Z' }, scalarUpdates: { scheduledAt: '2026-11-01T10:00:00.000Z' } },
      { customValues: { dueAt: '2026-11-02T10:00:00.000Z' }, scalarUpdates: { scheduledAt: '2026-11-02T10:00:00.000Z' } },
      { customValues: { priority: null }, scalarUpdates: { priority: null } },
      { customValues: { description: null }, scalarUpdates: { body: null } },
      { customValues: { due_at: null }, scalarUpdates: { scheduledAt: null } },
      { customValues: { dueAt: null }, scalarUpdates: { scheduledAt: null } },
    ])('maps only supplied metadata in $customValues', async ({ customValues, scalarUpdates }) => {
      const injectedFields = { reminderOffset: null }
      await updateTodo({ customFields: customValues, injectedFields })

      expect(mockCommandBus.execute).toHaveBeenCalledWith('customers.interactions.update', {
        input: { id: TODO_ID, injectedFields, customValues, ...scalarUpdates },
        ctx: mockContext.commandContext,
      })
    })
  })

  it('merges canonical adapter todos over legacy rows and returns deprecation headers', async () => {
    const legacyLink = {
      id: LINK_ID,
      todoId: TODO_ID,
      todoSource: 'example:todo',
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      createdAt: new Date('2026-01-01T10:00:00.000Z'),
      entity: {
        id: ENTITY_ID,
        displayName: 'Acme Corp',
        kind: 'company',
      },
    }
    const canonicalInteraction = {
      id: TODO_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      interactionType: 'task',
      source: 'adapter:todo',
      deletedAt: null,
    }

    mockEm.find.mockImplementation(async (ctor: unknown) => {
      if (ctor === CustomerTodoLink) return [legacyLink]
      if (ctor === CustomerInteraction) return [canonicalInteraction]
      return []
    })

    const res = await GET(new Request(`http://localhost/api/customers/todos?entityId=${ENTITY_ID}`))
    expect(res.status).toBe(200)
    expect(res.headers.get('Deprecation')).toBe('true')

    const body = await res.json()
    expect(body.items).toHaveLength(1)
    expect(body.items[0]).toMatchObject({
      id: TODO_ID,
      todoId: TODO_ID,
      todoTitle: 'Canonical task',
      todoSource: 'customers:interaction',
    })
  })

  it('delegates POST to canonical interactions and returns adapter headers', async () => {
    mockCommandBus.execute.mockResolvedValueOnce({ interactionId: TODO_ID })

    const res = await POST(
      new Request('http://localhost/api/customers/todos', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          entityId: ENTITY_ID,
          title: 'Create adapter task',
          todoCustom: { priority: 3 },
        }),
      }),
    )

    expect(res.status).toBe(201)
    expect(res.headers.get('Deprecation')).toBe('true')
    expect(mockCommandBus.execute).toHaveBeenCalledWith(
      'customers.interactions.create',
      expect.objectContaining({
        input: expect.objectContaining({
          entityId: ENTITY_ID,
          interactionType: 'task',
          title: 'Create adapter task',
          source: 'adapter:todo',
          customValues: expect.objectContaining({
            priority: 3,
          }),
          priority: 3,
        }),
      }),
    )
  })

  it('forwards todoCustom values to the canonical task create command', async () => {
    mockCommandBus.execute.mockResolvedValueOnce({ interactionId: TODO_ID })

    await POST(
      new Request('http://localhost/api/customers/todos', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          entityId: ENTITY_ID,
          title: 'Create adapter task with due date',
          injectedFields: { reminderOffset: 0 },
          todoCustom: {
            due_at: '2026-04-10T15:00:00.000Z',
            description: 'legacy due date check',
            priority: 3,
          },
        }),
      }),
    )

    expect(mockCommandBus.execute).toHaveBeenCalledWith(
      'customers.interactions.create',
      expect.objectContaining({
        input: expect.objectContaining({
          customValues: expect.objectContaining({
            due_at: '2026-04-10T15:00:00.000Z',
            description: 'legacy due date check',
            priority: 3,
          }),
          body: 'legacy due date check',
          injectedFields: { reminderOffset: 0 },
          scheduledAt: '2026-04-10T15:00:00.000Z',
          priority: 3,
        }),
      }),
    )
  })

  it('bridges legacy link deletion through canonical interactions when unified mode is off', async () => {
    const legacyLink = {
      id: LINK_ID,
      todoId: TODO_ID,
      todoSource: 'example:todo',
      organizationId: ORG_ID,
      tenantId: TENANT_ID,
      createdAt: new Date('2026-01-01T10:00:00.000Z'),
      entity: {
        id: ENTITY_ID,
        displayName: 'Acme Corp',
        kind: 'company',
      },
    }

    mockEm.findOne.mockImplementation(async (ctor: unknown, where: Record<string, unknown>) => {
      if (ctor === CustomerInteraction) return null
      if (ctor === CustomerTodoLink && where.id === LINK_ID) return legacyLink
      return null
    })
    mockCommandBus.execute
      .mockResolvedValueOnce({ interactionId: TODO_ID })
      .mockResolvedValueOnce({ ok: true })

    const res = await DELETE(
      new Request('http://localhost/api/customers/todos', {
        method: 'DELETE',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: LINK_ID }),
      }),
    )

    expect(res.status).toBe(200)
    expect(res.headers.get('Deprecation')).toBe('true')
    expect(mockCommandBus.execute).toHaveBeenNthCalledWith(
      1,
      'customers.interactions.create',
      expect.objectContaining({
        input: expect.objectContaining({
          id: TODO_ID,
          entityId: ENTITY_ID,
          interactionType: 'task',
          source: 'adapter:todo',
        }),
      }),
    )
    expect(mockCommandBus.execute).toHaveBeenNthCalledWith(
      2,
      'customers.interactions.delete',
      expect.objectContaining({
        input: { id: TODO_ID },
      }),
    )
  })

  it('pushes pagination and search to the DB layer in unified mode', async () => {
    const { resolveCustomerInteractionFeatureFlags } = jest.requireMock('../../../lib/interactionFeatureFlags')
    resolveCustomerInteractionFeatureFlags.mockResolvedValue({
      unified: true,
      legacyAdapters: true,
      externalSync: false,
    })

    const { listCanonicalTodoRows, listLegacyTodoRows } = jest.requireMock('../../../lib/todoCompatibility')
    listCanonicalTodoRows.mockResolvedValue({
      items: [],
      bridgeIds: new Set(),
      total: 317,
    })

    const res = await GET(
      new Request(
        `http://localhost/api/customers/todos?entityId=${ENTITY_ID}&page=4&pageSize=25&search=  Invoice  `,
      ),
    )
    expect(res.status).toBe(200)

    expect(listCanonicalTodoRows).toHaveBeenCalledTimes(1)
    expect(listLegacyTodoRows).not.toHaveBeenCalled()
    const call = listCanonicalTodoRows.mock.calls[0]
    const options = call[5]
    expect(options).toEqual(
      expect.objectContaining({
        entityId: ENTITY_ID,
        pagination: { page: 4, pageSize: 25 },
        searchText: 'invoice',
      }),
    )

    const body = await res.json()
    expect(body.total).toBe(317)
    expect(body.page).toBe(4)
    expect(body.pageSize).toBe(25)
    expect(body.totalPages).toBe(Math.ceil(317 / 25))
  })

  it('bounds per-source windows in merged non-unified mode', async () => {
    const { listCanonicalTodoRows, listLegacyTodoRows } = jest.requireMock('../../../lib/todoCompatibility')

    await GET(
      new Request(`http://localhost/api/customers/todos?entityId=${ENTITY_ID}&page=2&pageSize=50`),
    )

    expect(listLegacyTodoRows).toHaveBeenCalledTimes(1)
    expect(listCanonicalTodoRows).toHaveBeenCalledTimes(1)

    const legacyArgs = listLegacyTodoRows.mock.calls[0]
    expect(legacyArgs[5]).toEqual(expect.objectContaining({ limit: expect.any(Number) }))
    expect(legacyArgs[5].limit).toBeLessThanOrEqual(2000)
    expect(legacyArgs[5].limit).toBeGreaterThan(0)

    const canonicalArgs = listCanonicalTodoRows.mock.calls[0]
    expect(canonicalArgs[5]).toEqual(expect.objectContaining({ limit: expect.any(Number) }))
    expect(canonicalArgs[5].limit).toBeLessThanOrEqual(2000)
    expect(canonicalArgs[5].limit).toBeGreaterThan(0)
  })

  it('returns 410 when legacy adapters are disabled', async () => {
    const { resolveCustomerInteractionFeatureFlags } = jest.requireMock('../../../lib/interactionFeatureFlags')
    resolveCustomerInteractionFeatureFlags.mockResolvedValue({
      unified: true,
      legacyAdapters: false,
      externalSync: false,
    })

    const res = await GET(new Request(`http://localhost/api/customers/todos?entityId=${ENTITY_ID}`))

    expect(res.status).toBe(410)
    expect(res.headers.get('Deprecation')).toBe('true')
    expect(mockEm.find).not.toHaveBeenCalled()
  })

  it('blocks writes when legacy adapters are disabled', async () => {
    const { resolveCustomerInteractionFeatureFlags } = jest.requireMock('../../../lib/interactionFeatureFlags')
    resolveCustomerInteractionFeatureFlags.mockResolvedValue({
      unified: true,
      legacyAdapters: false,
      externalSync: false,
    })

    const res = await POST(
      new Request('http://localhost/api/customers/todos', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          entityId: ENTITY_ID,
          title: 'Create adapter task',
        }),
      }),
    )

    expect(res.status).toBe(410)
    expect(res.headers.get('Deprecation')).toBe('true')
    expect(mockCommandBus.execute).not.toHaveBeenCalled()
  })

  it('surfaces an interceptor rejection status while keeping the adapter headers', async () => {
    mockCommandBus.execute.mockRejectedValueOnce(
      new CommandInterceptorError('Missing required fields', {
        status: 422,
        body: { error: 'Missing required fields', missingFields: ['title'] },
      }),
    )

    const res = await POST(
      new Request('http://localhost/api/customers/todos', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ entityId: ENTITY_ID, title: 'Create adapter task' }),
      }),
    )

    expect(res.status).toBe(422)
    expect(res.headers.get('Deprecation')).toBe('true')
    await expect(res.json()).resolves.toEqual({
      error: 'Missing required fields',
      missingFields: ['title'],
    })
  })

  it('keeps the generic 500 when an interceptor rejection carries no status', async () => {
    mockCommandBus.execute.mockRejectedValueOnce(new CommandInterceptorError('Blocked without a status'))

    const res = await POST(
      new Request('http://localhost/api/customers/todos', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ entityId: ENTITY_ID, title: 'Create adapter task' }),
      }),
    )

    expect(res.status).toBe(500)
    expect(res.headers.get('Deprecation')).toBe('true')
    await expect(res.json()).resolves.toEqual({ error: 'Internal server error' })
  })
})
