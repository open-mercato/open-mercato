import { getWorkflowListPageBounds } from '../../data/pagination'
import { NextRequest } from 'next/server'
import { RawQueryFragment } from '@mikro-orm/core'
import type { CodeWorkflowDefinition } from '@open-mercato/shared/modules/workflows'
import { GET as listDefinitions, metadata as definitionsMetadata } from '../definitions/route'
import { GET as listInstances, metadata as instancesMetadata } from '../instances/route'
import { GET as listInstanceEvents, metadata as instanceEventsMetadata } from '../instances/[id]/events/route'
import { GET as listEvents, metadata as eventsMetadata } from '../events/route'
import { WorkflowDefinition, WorkflowEvent, WorkflowInstance } from '../../data/entities'
import { getAllCodeWorkflows } from '../../lib/code-registry'
import { createTiedTimestampOrdering, type TiedTimestampOrderOptions } from './helpers/tiedTimestampOrdering'

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn(),
}))

jest.mock('../../lib/code-registry', () => ({
  getAllCodeWorkflows: jest.fn(),
  getCodeWorkflow: jest.fn(),
}))

const tenantId = 'tenant-pagination'
const organizationId = 'organization-pagination'
const instanceId = '11111111-1111-4111-8111-111111111111'
const scopedWhere = { tenantId, organizationId: { $in: [organizationId] } }
const mockGetAllCodeWorkflows = jest.mocked(getAllCodeWorkflows)

const invalidOffsetQueries = [
  'limit=101',
  'limit=99999999999999999999999',
  'limit=-1',
  'limit=0',
  'limit=abc',
  'limit=1.5',
  'limit=50trailing',
  'limit=Infinity',
  'limit=NaN',
  'limit=1e309',
  'limit=',
  'limit=%20',
  'offset=100001',
  'offset=99999999999999999999999',
  'offset=-1',
  'offset=abc',
  'offset=1.5',
  'offset=10trailing',
  'offset=Infinity',
  'offset=NaN',
  'offset=1e309',
  'offset=',
  'offset=%20',
]

const offsetRoutes = [
  { name: 'definitions', path: 'definitions', run: listDefinitions, defaultLimit: 50 },
  { name: 'instances', path: 'instances', run: listInstances, defaultLimit: 50 },
  {
    name: 'instance events',
    path: `instances/${instanceId}/events`,
    run: (request: NextRequest) => listInstanceEvents(request, { params: Promise.resolve({ id: instanceId }) }),
    defaultLimit: 100,
  },
]

function codeDefinition(workflowId: string, workflowName: string): CodeWorkflowDefinition {
  return {
    workflowId,
    workflowName,
    description: null,
    version: 1,
    enabled: true,
    metadata: null,
    moduleId: 'pagination_tests',
    definition: {
      steps: [
        { stepId: 'start', stepName: 'Start', stepType: 'START' },
        { stepId: 'end', stepName: 'End', stepType: 'END' },
      ],
      transitions: [{ transitionId: 'finish', fromStepId: 'start', toStepId: 'end', trigger: 'auto' }],
    },
  }
}

function databaseDefinition(index: number) {
  return {
    id: `database-${index}`,
    workflowId: `database-${index}`,
    workflowName: `Workflow ${String(index).padStart(6, '0')}`,
    version: 1,
    definition: { steps: [], transitions: [] },
    enabled: true,
    kind: 'workflow',
    lifecycle: 'published',
    tenantId,
    organizationId,
  }
}

describe('Workflow list pagination boundaries', () => {
  test.each([
    { pageSize: 20, total: 100021, lastAccessiblePage: 5001, reachableTotal: 100020 },
    { pageSize: 50, total: 100051, lastAccessiblePage: 2001, reachableTotal: 100050 },
  ])('table pagination only advertises reachable rows at page size $pageSize', ({
    pageSize, total, lastAccessiblePage, reachableTotal,
  }) => {
    expect(getWorkflowListPageBounds(total, pageSize)).toEqual({
      lastAccessiblePage,
      reachableTotal,
      totalPages: lastAccessiblePage,
    })
    expect(getWorkflowListPageBounds(51, pageSize)).toEqual({
      lastAccessiblePage,
      reachableTotal: 51,
      totalPages: Math.ceil(51 / pageSize),
    })
  })

  let mockEm: {
    find: jest.Mock
    createQueryBuilder: jest.Mock
    findOne: jest.Mock
    findAndCount: jest.Mock
    count: jest.Mock
  }
  let mockShadowQuery: { select: jest.Mock; where: jest.Mock; execute: jest.Mock }
  let mockRbacService: { userHasAllFeatures: jest.Mock }

  beforeEach(() => {
    jest.clearAllMocks()
    mockGetAllCodeWorkflows.mockReturnValue([])
    mockShadowQuery = {
      select: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      execute: jest.fn().mockResolvedValue([]),
    }
    mockEm = {
      createQueryBuilder: jest.fn().mockReturnValue(mockShadowQuery),
      find: jest.fn().mockResolvedValue([]),
      findOne: jest.fn().mockResolvedValue({ id: instanceId }),
      findAndCount: jest.fn().mockResolvedValue([[], 0]),
      count: jest.fn().mockResolvedValue(0),
    }
    mockRbacService = { userHasAllFeatures: jest.fn().mockResolvedValue(true) }

    const { createRequestContainer } = require('@open-mercato/shared/lib/di/container')
    createRequestContainer.mockResolvedValue({
      resolve: (name: string) => {
        if (name === 'em') return mockEm
        if (name === 'rbacService') return mockRbacService
        return null
      },
    })
    const { getAuthFromRequest } = require('@open-mercato/shared/lib/auth/server')
    getAuthFromRequest.mockResolvedValue({ sub: 'pagination-user', tenantId, orgId: organizationId })
    const { resolveOrganizationScopeForRequest } = require('@open-mercato/core/modules/directory/utils/organizationScope')
    resolveOrganizationScopeForRequest.mockResolvedValue({ selectedId: organizationId })
  })

  function expectNoDataLookup() {
    expect(mockEm.find).not.toHaveBeenCalled()
    expect(mockEm.createQueryBuilder).not.toHaveBeenCalled()
    expect(mockEm.findOne).not.toHaveBeenCalled()
    expect(mockEm.findAndCount).not.toHaveBeenCalled()
    expect(mockEm.count).not.toHaveBeenCalled()
  }

  test('retains authentication and feature gates on all four list endpoints', () => {
    expect(definitionsMetadata.GET).toMatchObject({ requireAuth: true, requireFeatures: ['workflows.definitions.view'] })
    expect(eventsMetadata).toMatchObject({ requireAuth: true, requireFeatures: ['workflows.events.view'] })
    expect(instancesMetadata.POST).toMatchObject({ requireAuth: true, requireFeatures: ['workflows.instances.create'] })
    expect(definitionsMetadata.POST).toMatchObject({ requireAuth: true, requireFeatures: ['workflows.definitions.create'] })
    for (const metadata of [instancesMetadata.GET, instanceEventsMetadata]) {
      expect(metadata).toMatchObject({ requireAuth: true, requireFeatures: ['workflows.instances.view'] })
    }
  })

  describe.each(offsetRoutes)('$name', ({ path, run, defaultLimit }) => {
    test.each(invalidOffsetQueries)('rejects %s before reading workflow data', async (query) => {
      const response = await run(new NextRequest(`http://localhost/api/workflows/${path}?${query}`))

      expect(response.status).toBe(400)
      expect(await response.json()).toHaveProperty('error')
      expectNoDataLookup()
    })

    test('preserves the default pagination envelope', async () => {
      const response = await run(new NextRequest(`http://localhost/api/workflows/${path}`))

      expect(response.status).toBe(200)
      expect((await response.json()).pagination).toEqual({
        total: 0,
        limit: defaultLimit,
        offset: 0,
        hasMore: false,
      })
    })
  })

  test.each([
    'pageSize=101', 'pageSize=99999999999999999999999', 'pageSize=0', 'pageSize=-1',
    'pageSize=abc', 'pageSize=1.5', 'pageSize=50trailing', 'pageSize=Infinity',
    'pageSize=NaN', 'pageSize=1e309', 'pageSize=', 'pageSize=%20',
    'page=0', 'page=-1', 'page=abc', 'page=1.5', 'page=10trailing',
    'page=Infinity', 'page=NaN', 'page=1e309', 'page=', 'page=%20',
    'page=100002&pageSize=1', 'page=1002&pageSize=100',
    'page=9007199254740992&pageSize=100',
  ])('global events reject %s before reading workflow data', async (query) => {
    const response = await listEvents(new NextRequest(`http://localhost/api/workflows/events?${query}`))

    expect(response.status).toBe(400)
    expect(await response.json()).toHaveProperty('error')
    expectNoDataLookup()
  })

  test('global events preserve defaults and scope both event and related-instance reads', async () => {
    const response = await listEvents(new NextRequest('http://localhost/api/workflows/events'))

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ items: [], total: 0, page: 1, pageSize: 50, totalPages: 0 })
    expect(mockEm.findAndCount).toHaveBeenCalledWith(
      WorkflowEvent,
      expect.objectContaining(scopedWhere),
      expect.objectContaining({ limit: 50, offset: 0 }),
    )
    expect(mockEm.find).toHaveBeenCalledWith(WorkflowInstance, expect.objectContaining(scopedWhere), undefined)
    expect(mockRbacService.userHasAllFeatures).toHaveBeenCalledWith(
      'pagination-user', ['workflows.events.view'], { tenantId, organizationId },
    )
  })

  test('global events accept the maximum derived offset without advertising an inaccessible page', async () => {
    mockEm.findAndCount.mockResolvedValue([[], 100101])
    const response = await listEvents(new NextRequest('http://localhost/api/workflows/events?page=1001&pageSize=100'))

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ total: 100101, page: 1001, totalPages: 1001 })
    expect(mockEm.findAndCount).toHaveBeenCalledWith(
      WorkflowEvent, expect.objectContaining(scopedWhere), expect.objectContaining({ limit: 100, offset: 100000 }),
    )
  })

  test('instances accept boundary values without weakening tenant and organization predicates', async () => {
    mockEm.findAndCount.mockResolvedValue([[], 100101])
    const response = await listInstances(new NextRequest('http://localhost/api/workflows/instances?limit=100&offset=100000'))

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ pagination: { total: 100101, hasMore: false } })
    expect(mockEm.findAndCount).toHaveBeenCalledWith(
      WorkflowInstance, expect.objectContaining(scopedWhere), expect.objectContaining({ limit: 100, offset: 100000 }),
    )
  })

  test('instance events scope the parent lookup and paginated events at the boundary', async () => {
    const response = await listInstanceEvents(
      new NextRequest(`http://localhost/api/workflows/instances/${instanceId}/events?limit=100&offset=100000`),
      { params: Promise.resolve({ id: instanceId }) },
    )

    expect(response.status).toBe(200)
    expect(mockEm.findOne).toHaveBeenCalledWith(
      WorkflowInstance, expect.objectContaining({ id: instanceId, ...scopedWhere }), undefined,
    )
    expect(mockEm.findAndCount).toHaveBeenCalledWith(
      WorkflowEvent,
      expect.objectContaining({ workflowInstanceId: instanceId, ...scopedWhere }),
      expect.objectContaining({ limit: 100, offset: 100000 }),
    )
  })

  test('global events order by the requested field with an id tiebreak in the same direction', async () => {
    await listEvents(new NextRequest('http://localhost/api/workflows/events?page=2&pageSize=10'))
    await listEvents(new NextRequest('http://localhost/api/workflows/events?sortField=eventType&sortDir=asc'))

    const defaultOrder = mockEm.findAndCount.mock.calls[0][2].orderBy
    expect(defaultOrder).toEqual({ occurredAt: 'desc', id: 'desc' })
    expect(Object.keys(defaultOrder)).toEqual(['occurredAt', 'id'])
    const requestedOrder = mockEm.findAndCount.mock.calls[1][2].orderBy
    expect(requestedOrder).toEqual({ eventType: 'asc', id: 'asc' })
    expect(Object.keys(requestedOrder)).toEqual(['eventType', 'id'])
  })

  test('global events walk every page exactly once when events share a timestamp', async () => {
    const occurredAt = new Date('2026-11-01T10:00:00.000Z')
    const events = [1, 2, 3, 4, 5].map((id) => ({
      id,
      workflowInstanceId: instanceId,
      stepInstanceId: null,
      eventType: 'STEP_ENTERED',
      eventData: {},
      occurredAt,
      userId: null,
    }))
    const orderPage = createTiedTimestampOrdering(events)
    mockEm.findAndCount.mockImplementation(async (_entity: unknown, _where: unknown, options: TiedTimestampOrderOptions) => [
      orderPage(options),
      events.length,
    ])

    const seen: string[] = []
    for (const page of [1, 2, 3]) {
      const response = await listEvents(new NextRequest(`http://localhost/api/workflows/events?page=${page}&pageSize=2`))
      const body = await response.json()
      seen.push(...body.items.map((item: { id: string }) => item.id))
    }

    expect(seen).toEqual(['5', '4', '3', '2', '1'])
  })

  test('instance events order by occurredAt with an id tiebreak so tied events page deterministically', async () => {
    await listInstanceEvents(
      new NextRequest(`http://localhost/api/workflows/instances/${instanceId}/events?limit=2&offset=2`),
      { params: Promise.resolve({ id: instanceId }) },
    )

    expect(mockEm.findAndCount.mock.calls[0][2]).toEqual({
      orderBy: { occurredAt: 'DESC', id: 'DESC' },
      limit: 2,
      offset: 2,
    })
  })

  test('instance events walk every page exactly once when one engine step writes events in the same millisecond', async () => {
    const occurredAt = new Date('2026-11-01T10:00:00.000Z')
    const events = [11, 12, 13, 14, 15].map((id) => ({ id, workflowInstanceId: instanceId, occurredAt }))
    const orderPage = createTiedTimestampOrdering(events)
    mockEm.findAndCount.mockImplementation(async (_entity: unknown, _where: unknown, options: TiedTimestampOrderOptions) => [
      orderPage(options),
      events.length,
    ])

    const seen: number[] = []
    for (const offset of [0, 2, 4]) {
      const response = await listInstanceEvents(
        new NextRequest(`http://localhost/api/workflows/instances/${instanceId}/events?limit=2&offset=${offset}`),
        { params: Promise.resolve({ id: instanceId }) },
      )
      const body = await response.json()
      seen.push(...body.data.map((event: { id: number }) => event.id))
    }

    expect(seen).toEqual([15, 14, 13, 12, 11])
  })

  test('definitions fetch a single database page at a large offset without reading the prefix', async () => {
    const definitions = [databaseDefinition(100000), databaseDefinition(100001)]
    mockEm.count.mockResolvedValue(100010)
    mockEm.find.mockResolvedValue(definitions)

    const response = await listDefinitions(new NextRequest('http://localhost/api/workflows/definitions?limit=2&offset=100000'))
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body.data.map((row: { id: string }) => row.id)).toEqual(definitions.map((row) => row.id))
    expect(body.pagination).toEqual({ total: 100010, limit: 2, offset: 100000, hasMore: false })
    expect(mockEm.find).toHaveBeenCalledTimes(1)
    expect(mockEm.find).toHaveBeenCalledWith(
      WorkflowDefinition,
      expect.objectContaining({ ...scopedWhere, deletedAt: null }),
      expect.objectContaining({ limit: 2, offset: 100000, orderBy: expect.any(Array) }),
    )
    const orderBy = mockEm.find.mock.calls[0][2].orderBy as Array<Record<PropertyKey, unknown>>
    expect(orderBy).toHaveLength(2)
    const nameOrderKey = Reflect.ownKeys(orderBy[0])[0]
    expect(RawQueryFragment.getKnownFragment(nameOrderKey)?.sql).toContain('.workflow_name COLLATE "C"')
    expect(orderBy[0][nameOrderKey]).toBe('ASC')
    expect(orderBy[1]).toEqual({ id: 'ASC' })
  })

  test.each([0, 1, 3, 5, 7, 10, 11, 13])('definitions preserve merged ordering at offset %i', async (offset) => {
    const definitions = Array.from({ length: 10 }, (_, index) => databaseDefinition(index))
    const codeDefinitions = [
      codeDefinition('code-before', 'Before'),
      codeDefinition('code-middle', 'Workflow 000004.5'),
      codeDefinition('code-equal', 'Workflow 000005'),
      codeDefinition('code-after', 'Zebra'),
    ]
    mockGetAllCodeWorkflows.mockReturnValue(codeDefinitions)
    mockEm.count.mockResolvedValue(definitions.length)
    mockEm.find.mockImplementation(async (
      _entity: unknown,
      _where: unknown,
      options: { limit: number; offset?: number },
    ) => definitions.slice(options.offset ?? 0, (options.offset ?? 0) + options.limit))
    const expected = [...definitions, ...codeDefinitions.map((definition) => ({
      ...definition, id: `code:${definition.workflowId}`,
    }))].sort((left, right) => Buffer.compare(Buffer.from(left.workflowName), Buffer.from(right.workflowName))).slice(offset, offset + 3)

    const response = await listDefinitions(new NextRequest(`http://localhost/api/workflows/definitions?limit=3&offset=${offset}`))
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body.data.map((row: { id: string }) => row.id)).toEqual(expected.map((row) => row.id))
    expect(body.pagination).toEqual({ total: 14, limit: 3, offset, hasMore: offset + 3 < 14 })
    for (const call of mockEm.find.mock.calls) {
      expect(call[2]).toMatchObject({ limit: 7, offset: Math.max(0, offset - 4) })
    }
  })

  test.each([0, 3, 6, 9, 12])('definitions merge case and Unicode names in UTF-8 byte order at offset %i', async (offset) => {
    const databaseNames = ['B', 'D', 'a', 'c', 'é', '𝒜']
    const codeNames = ['A', 'C', 'b', 'd', 'e', 'ø', '\uE000', '𝒝']
    const expectedNames = ['A', 'B', 'C', 'D', 'a', 'b', 'c', 'd', 'e', 'é', 'ø', '\uE000', '𝒜', '𝒝']
    const definitions = databaseNames.map((workflowName, index) => ({ ...databaseDefinition(index), workflowName }))
    mockGetAllCodeWorkflows.mockReturnValue(codeNames.map((name, index) => codeDefinition(`code-${index}`, name)))
    mockEm.count.mockResolvedValue(definitions.length)
    mockEm.find.mockImplementation(async (
      _entity: unknown,
      _where: unknown,
      options: { limit: number; offset?: number },
    ) => definitions.slice(options.offset ?? 0, (options.offset ?? 0) + options.limit))

    const response = await listDefinitions(new NextRequest(`http://localhost/api/workflows/definitions?limit=3&offset=${offset}`))
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body.data.map((row: { workflowName: string }) => row.workflowName)).toEqual(expectedNames.slice(offset, offset + 3))
    expect(body.pagination).toEqual({ total: 14, limit: 3, offset, hasMore: offset + 3 < 14 })
  })

  test('definitions use bounded shadow checks and retain the database override in merged pages', async () => {
    const shadowedCode = codeDefinition('overridden', 'Before')
    const visibleCode = codeDefinition('code-visible', 'Workflow 000001.5')
    const override = { ...databaseDefinition(1), workflowId: shadowedCode.workflowId, codeWorkflowId: shadowedCode.workflowId }
    const definitions = [databaseDefinition(0), override, databaseDefinition(2)]
    mockGetAllCodeWorkflows.mockReturnValue([shadowedCode, visibleCode])
    mockEm.count.mockResolvedValue(3)
    mockShadowQuery.execute.mockResolvedValue([{ workflowId: shadowedCode.workflowId }])
    mockEm.find.mockImplementation(async (
      _entity: unknown,
      _where: unknown,
      options: { limit: number; offset?: number },
    ) => definitions.slice(options.offset ?? 0, (options.offset ?? 0) + options.limit))

    const response = await listDefinitions(new NextRequest('http://localhost/api/workflows/definitions?limit=2&offset=1'))
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body.data.map((row: { id: string }) => row.id)).toEqual([override.id, 'code:code-visible'])
    expect(body.pagination.total).toBe(4)
    expect(mockEm.createQueryBuilder).toHaveBeenCalledTimes(1)
    expect(mockEm.createQueryBuilder).toHaveBeenCalledWith(WorkflowDefinition)
    expect(mockShadowQuery.select).toHaveBeenCalledWith('workflowId', true)
    expect(mockShadowQuery.where).toHaveBeenCalledWith(expect.objectContaining({
      ...scopedWhere,
      deletedAt: null,
      workflowId: { $in: [shadowedCode.workflowId, visibleCode.workflowId] },
    }))
    expect(mockEm.find).toHaveBeenCalledWith(
      WorkflowDefinition, expect.objectContaining(scopedWhere), expect.objectContaining({ limit: 3, offset: 0 }),
    )
  })

  test('definitions return an empty page beyond the merged total without fetching database definitions', async () => {
    mockEm.count.mockResolvedValue(5)

    const response = await listDefinitions(new NextRequest('http://localhost/api/workflows/definitions?limit=2&offset=100000'))

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ data: [], pagination: { total: 5, limit: 2, offset: 100000, hasMore: false } })
    expect(mockEm.find).not.toHaveBeenCalled()
  })
})
