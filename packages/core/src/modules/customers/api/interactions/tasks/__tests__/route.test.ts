/** @jest-environment node */

import { sql, type RawBuilder, type SqlBool } from 'kysely'
import { RawQueryFragment } from '@mikro-orm/core'
import { CustomerInteraction } from '../../../../data/entities'
import {
  CUSTOMER_INTERACTION_TASK_SOURCE,
  CUSTOMER_INTERACTION_TODO_ADAPTER_SOURCE,
  EXAMPLE_TODO_SOURCE,
} from '../../../../lib/interactionCompatibility'
import { createRecordingKysely, isCountQuery } from '../../../../lib/__tests__/recordingKysely'
import { GET } from '../route'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (key: string, fallback?: string) => fallback ?? key,
  }),
}))

jest.mock('../../../../lib/interactionRequestContext', () => ({
  resolveCustomersRequestContext: jest.fn(),
}))

jest.mock('../../../../lib/interactionFeatureFlags', () => ({
  resolveCustomerInteractionFeatureFlags: jest.fn(),
}))

type TaskReadGuardStub = {
  isActive: boolean
  ormScope: (entityId: string) => Promise<{ kind: 'unrestricted' } | { kind: 'deny' } | { kind: 'rows' }>
  filterIds: (entityId: string, ids: readonly string[]) => Promise<string[]>
  filterRows?: <T>(entityId: string, rows: T[], getId: (row: T) => unknown) => Promise<T[]>
  rowPredicate: (entityId: string, alias: string) => Promise<RawBuilder<SqlBool> | null>
}
let mockReadGuard: TaskReadGuardStub | null = null
jest.mock('@open-mercato/shared/lib/access/route', () => {
  const actual = jest.requireActual('@open-mercato/shared/lib/access/route')
  return {
    ...actual,
    resolveRouteRecordReadGuard: (...args: unknown[]) =>
      mockReadGuard ?? actual.resolveRouteRecordReadGuard(...args),
  }
})

jest.mock('../../../../lib/interactionReadModel', () => ({
  hydrateCanonicalInteractions: jest.fn(async ({ interactions }) =>
    interactions.map((interaction: FakeInteraction) => ({
      id: interaction.id,
      interactionType: 'task',
      title: interaction.title,
      status: interaction.status ?? 'planned',
      createdAt: interaction.createdAt.toISOString(),
      updatedAt: (interaction.updatedAt ?? interaction.createdAt).toISOString(),
      tenantId: interaction.tenantId,
      organizationId: interaction.organizationId,
      entityId: interaction.entity,
      _integrations: null,
      customValues: null,
    })),
  ),
  loadCustomerSummaries: jest.fn(async () => new Map()),
}))

const TENANT = '00000000-0000-0000-0000-000000000001'
const ORG = '00000000-0000-0000-0000-000000000002'
const OTHER_ORG = '00000000-0000-0000-0000-000000000003'
const OTHER_TENANT = '00000000-0000-0000-0000-000000000004'
const PERSON = '00000000-0000-4000-8000-000000000010'
const COMPANY = '00000000-0000-4000-8000-000000000011'

type FakeInteraction = {
  id: string
  interactionType: string
  source: string | null
  title: string
  entity: string | null
  tenantId: string
  organizationId: string
  createdAt: Date
  deletedAt: Date | null
  status?: string
  updatedAt?: Date
}

type FakeTodoLink = {
  id: string
  todoId: string
  todoSource: string
  entity: string
  tenantId: string
  organizationId: string
  createdAt: Date
  createdByUserId: string | null
}

type FakeStore = {
  interactions: FakeInteraction[]
  links: FakeTodoLink[]
}

function makeInteraction(overrides: Partial<FakeInteraction> & { id: string }): FakeInteraction {
  return {
    interactionType: 'task',
    source: null,
    title: 'Canonical task',
    entity: PERSON,
    tenantId: TENANT,
    organizationId: ORG,
    createdAt: new Date('2026-08-01T10:00:00.000Z'),
    deletedAt: null,
    ...overrides,
  }
}

function makeTodoLink(overrides: Partial<FakeTodoLink> & { id: string; todoId: string }): FakeTodoLink {
  return {
    todoSource: EXAMPLE_TODO_SOURCE,
    entity: PERSON,
    tenantId: TENANT,
    organizationId: ORG,
    createdAt: new Date('2026-07-01T10:00:00.000Z'),
    createdByUserId: null,
    ...overrides,
  }
}

function matchesWhere(record: Record<string, unknown>, where: Record<string, unknown>): boolean {
  for (const key of Object.getOwnPropertySymbols(where)) {
    const fragment = RawQueryFragment.getKnownFragment(key)
    if (!fragment?.sql.includes('."id" != ?')) continue
    const field = fragment.sql.includes('customer_entities') ? 'entity' : 'id'
    if (record[field] === fragment.params[0]) return false
  }
  return Object.entries(where).every(([key, condition]) => {
    if (key === '$or') {
      return (condition as Array<Record<string, unknown>>).some((clause) =>
        matchesWhere(record, clause),
      )
    }
    if (key === '$and') {
      return (condition as Array<Record<string, unknown>>).every((clause) =>
        matchesWhere(record, clause),
      )
    }
    const value = record[key]
    if (condition !== null && typeof condition === 'object' && !(condition instanceof Date)) {
      const operators = condition as Record<string, unknown>
      if ('$in' in operators) return (operators.$in as unknown[]).includes(value)
      if ('$ilike' in operators) {
        const needle = String(operators.$ilike).replace(/%/g, '').toLowerCase()
        return typeof value === 'string' && value.toLowerCase().includes(needle)
      }
      if (value instanceof Date) {
        const gte = operators.$gte
        const lt = operators.$lt
        return (!(gte instanceof Date) || value >= gte) && (!(lt instanceof Date) || value < lt)
      }
      if (typeof value === 'string' && typeof operators.$lt === 'string') {
        return value < operators.$lt
      }
      return false
    }
    return value === condition
  })
}

function createFakeEntityManager(store: FakeStore) {
  const select = (entity: unknown, where: Record<string, unknown>, orderBy?: unknown) => {
    const rows: Array<Record<string, unknown>> =
      entity === CustomerInteraction
        ? (store.interactions as unknown as Array<Record<string, unknown>>)
        : (store.links as unknown as Array<Record<string, unknown>>)
    return rows
      .filter((row) => matchesWhere(row, where))
      .sort((left, right) => {
        const leftTime = (left.createdAt as Date).getTime()
        const rightTime = (right.createdAt as Date).getTime()
        return rightTime - leftTime || (Array.isArray(orderBy)
          ? String(right.id).localeCompare(String(left.id))
          : 0)
      })
  }

  const find = jest.fn(
    async (entity: unknown, where: Record<string, unknown>, options?: Record<string, unknown>) => {
      const matched = select(entity, where, options?.orderBy)
      const limit = typeof options?.limit === 'number' ? options.limit : undefined
      return limit === undefined ? matched : matched.slice(0, limit)
    },
  )

  const findAndCount = jest.fn(
    async (entity: unknown, where: Record<string, unknown>, options?: Record<string, unknown>) => {
      const matched = select(entity, where)
      const offset = typeof options?.offset === 'number' ? options.offset : 0
      const limit = typeof options?.limit === 'number' ? options.limit : undefined
      const page = limit === undefined ? matched.slice(offset) : matched.slice(offset, offset + limit)
      return [page, matched.length]
    },
  )

  const kysely = createRecordingKysely((query) => {
    const entityIdMatch = query.sql.match(/"entity_id" = \$(\d+)/)
    const entityId = entityIdMatch ? (query.parameters[Number(entityIdMatch[1]) - 1] as string) : undefined
    const deniedInteractionMatch = query.sql.match(/"task"\."id" != \$(\d+)/)
    const deniedInteractionId = deniedInteractionMatch
      ? (query.parameters[Number(deniedInteractionMatch[1]) - 1] as string)
      : undefined
    const deniedCustomerMatch = query.sql.match(/"parent_customer"\."id" != \$(\d+)/)
    const deniedCustomerId = deniedCustomerMatch
      ? (query.parameters[Number(deniedCustomerMatch[1]) - 1] as string)
      : undefined
    const allowNullTaskEntity = query.sql.includes('"task"."entity_id" is null')
    const heads = mergedTodoHeads(store, entityId, {
      deniedInteractionId,
      deniedCustomerId,
      allowNullTaskEntity,
    })
    if (isCountQuery(query)) return [{ total: String(heads.length) }]
    const [limit, offset] = query.parameters.slice(-2) as number[]
    const fractional = [limit, offset].find((value) => !Number.isInteger(value))
    if (fractional !== undefined) {
      throw new Error(`[internal] invalid input syntax for type bigint: "${fractional}"`)
    }
    return heads.slice(offset, offset + limit)
  })

  return {
    find,
    findAndCount,
    getKysely: () => kysely.db,
    kyselyQueries: kysely.queries,
    fork: () => ({ find, findAndCount }),
  }
}

function mergedTodoHeads(
  store: FakeStore,
  entityId?: string,
  pushedPredicates?: {
    deniedInteractionId?: string
    deniedCustomerId?: string
    allowNullTaskEntity?: boolean
  },
) {
  const inScope = (row: { tenantId: string; organizationId: string; entity: string | null }) =>
    row.tenantId === TENANT && row.organizationId === ORG && (!entityId || row.entity === entityId)
  const tasks = store.interactions.filter((task) => inScope(task) && task.interactionType === 'task')
  const taskIds = new Set(tasks.map((task) => task.id))
  const deniedInteractionId = pushedPredicates?.deniedInteractionId
  const deniedCustomerId = pushedPredicates?.deniedCustomerId
  const allowNullTaskEntity = pushedPredicates?.allowNullTaskEntity ?? false
  return [
    ...store.links
      .filter((link) => inScope(link) && !taskIds.has(link.todoId))
      .filter((link) => !deniedCustomerId || link.entity !== deniedCustomerId)
      .map((link) => ({ id: link.id, created_at: link.createdAt, legacy: true })),
    ...tasks
      .filter((task) => !task.deletedAt)
      .filter((task) => !deniedInteractionId || task.id !== deniedInteractionId)
      .filter((task) => {
        if (!deniedCustomerId) return true
        if (task.entity === null) return allowNullTaskEntity
        return task.entity !== deniedCustomerId
      })
      .map((task) => ({ id: task.id, created_at: task.createdAt, legacy: false })),
  ].sort((left, right) => {
    const delta = right.created_at.getTime() - left.created_at.getTime()
    return delta !== 0 ? delta : right.id.localeCompare(left.id)
  })
}

function createQueryEngine(store: FakeStore) {
  const linksByTodoId = new Map(store.links.map((link) => [link.todoId, link]))
  return {
    query: jest.fn(async (_source: string, options: {
      filters: { id: { $in: string[] } }
      page: { pageSize: number }
    }) => ({
      items: options.filters.id.$in
        .slice(0, options.page.pageSize)
        .flatMap((id) => linksByTodoId.get(id) ?? [])
        .map((link) => ({
          id: link.todoId,
          title: `Legacy ${link.todoId.slice(-4)}`,
          is_done: false,
          organization_id: link.organizationId,
        })),
    })),
  }
}

function primeRequestContext(store: FakeStore) {
  const em = createFakeEntityManager(store)
  const queryEngine = createQueryEngine(store)
  const container = {
    resolve: jest.fn((name: string) => {
      if (name === 'queryEngine') return queryEngine
      throw new Error(`[internal] Unexpected container resolve: ${name}`)
    }),
  }
  const { resolveCustomersRequestContext } = jest.requireMock(
    '../../../../lib/interactionRequestContext',
  )
  resolveCustomersRequestContext.mockResolvedValue({
    auth: { tenantId: TENANT, orgId: ORG, sub: 'user-1' },
    em,
    organizationIds: [ORG],
    container,
    selectedOrganizationId: ORG,
  })
  return { em, container, queryEngine }
}

function setUnified(unified: boolean) {
  const { resolveCustomerInteractionFeatureFlags } = jest.requireMock(
    '../../../../lib/interactionFeatureFlags',
  )
  resolveCustomerInteractionFeatureFlags.mockResolvedValue({
    unified,
    legacyAdapters: true,
    externalSync: false,
  })
}

function canonicalWhereClauses(em: ReturnType<typeof createFakeEntityManager>) {
  return [...em.find.mock.calls, ...em.findAndCount.mock.calls]
    .filter(([entity]) => entity === CustomerInteraction)
    .map(([, where]) => where as Record<string, unknown>)
}

type AggregateItem = {
  id: string
  todoId: string
  todoSource: string
  todoTitle: string | null
}

type AggregateResponse = {
  items: AggregateItem[]
  total: number
  page: number
  pageSize: number
  totalPages: number
}

async function callRoute(query = ''): Promise<{ status: number; body: AggregateResponse }> {
  const res = await GET(new Request(`http://localhost/api/customers/interactions/tasks${query}`))
  return { status: res.status, body: (await res.json()) as AggregateResponse }
}

describe('GET /api/customers/interactions/tasks', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockReadGuard = null
  })

  it('returns a canonical task written without a source in compatibility mode', async () => {
    const store: FakeStore = {
      interactions: [
        makeInteraction({ id: 'aaaaaaaa-0000-0000-0000-000000000001', title: 'Call the person' }),
        makeInteraction({
          id: 'aaaaaaaa-0000-0000-0000-000000000002',
          title: 'Call the company',
          entity: COMPANY,
          createdAt: new Date('2026-08-02T10:00:00.000Z'),
        }),
      ],
      links: [],
    }
    const { em } = primeRequestContext(store)
    setUnified(false)

    const { status, body } = await callRoute('?page=1&pageSize=50')

    expect(status).toBe(200)
    expect(body.total).toBe(2)
    expect(body.items.map((item) => item.todoTitle)).toEqual([
      'Call the company',
      'Call the person',
    ])
    expect(body.items.every((item) => item.todoSource === CUSTOMER_INTERACTION_TASK_SOURCE)).toBe(true)
    for (const where of canonicalWhereClauses(em)) {
      expect(where).not.toHaveProperty('source')
    }
  })

  it('returns each logical task once when a legacy link and its adapter bridge both exist', async () => {
    const bridgedTodoId = 'bbbbbbbb-0000-0000-0000-000000000001'
    const store: FakeStore = {
      interactions: [
        makeInteraction({
          id: bridgedTodoId,
          title: 'Bridged legacy task',
          source: CUSTOMER_INTERACTION_TODO_ADAPTER_SOURCE,
        }),
        makeInteraction({
          id: 'aaaaaaaa-0000-0000-0000-000000000003',
          title: 'Source-less task',
          createdAt: new Date('2026-08-03T10:00:00.000Z'),
        }),
      ],
      links: [makeTodoLink({ id: 'cccccccc-0000-0000-0000-000000000001', todoId: bridgedTodoId })],
    }
    primeRequestContext(store)
    setUnified(false)

    const { status, body } = await callRoute('?page=1&pageSize=50')

    expect(status).toBe(200)
    expect(body.total).toBe(2)
    expect(body.items.map((item) => item.todoTitle)).toEqual([
      'Source-less task',
      'Bridged legacy task',
    ])
    expect(
      body.items.filter((item) => item.todoId === bridgedTodoId),
    ).toHaveLength(1)
  })

  it.each([false, true])('preserves native task identity, completion and versions on person pages (unified=%s)', async (unified) => {
    const updatedAt = new Date('2026-10-16T10:00:00.000Z')
    const nativeId = 'aaaaaaaa-0000-0000-0000-000000000020'
    const sourcedId = 'aaaaaaaa-0000-0000-0000-000000000021'
    const store: FakeStore = {
      interactions: [
        makeInteraction({ id: nativeId, title: 'Native person task' }),
        makeInteraction({
          id: sourcedId,
          source: 'manual',
          title: 'Completed native task',
          status: 'done',
          updatedAt,
          createdAt: new Date('2026-08-02T10:00:00.000Z'),
        }),
        makeInteraction({ id: 'aaaaaaaa-0000-0000-0000-000000000022', entity: COMPANY }),
        makeInteraction({ id: 'aaaaaaaa-0000-0000-0000-000000000023', organizationId: OTHER_ORG }),
        makeInteraction({ id: 'aaaaaaaa-0000-0000-0000-000000000024', tenantId: OTHER_TENANT }),
      ],
      links: [],
    }
    const { em } = primeRequestContext(store)
    setUnified(unified)

    const first = await callRoute(`?entityId=${PERSON}&page=1&pageSize=1`)
    const second = await callRoute(`?entityId=${PERSON}&page=2&pageSize=1`)
    const pastEnd = await callRoute(`?entityId=${PERSON}&page=3&pageSize=1`)

    expect(first.status).toBe(200)
    expect(first.body).toMatchObject({ total: 2, page: 1, pageSize: 1, totalPages: 2 })
    expect(first.body.items).toEqual([expect.objectContaining({
      id: sourcedId,
      todoId: sourcedId,
      todoSource: CUSTOMER_INTERACTION_TASK_SOURCE,
      todoIsDone: true,
      todoUpdatedAt: updatedAt.toISOString(),
    })])
    expect(second.body.items).toEqual([expect.objectContaining({
      id: nativeId,
      todoId: nativeId,
      todoIsDone: false,
    })])
    expect(pastEnd.body.items).toEqual([])
    for (const where of canonicalWhereClauses(em)) {
      expect(where).toMatchObject({ entity: PERSON, tenantId: TENANT, organizationId: { $in: [ORG] } })
      expect(where).not.toHaveProperty('source')
    }
  })

  it('keeps an unbridged legacy todo link visible alongside canonical tasks', async () => {
    const store: FakeStore = {
      interactions: [
        makeInteraction({ id: 'aaaaaaaa-0000-0000-0000-000000000004', title: 'Canonical only' }),
      ],
      links: [
        makeTodoLink({
          id: 'cccccccc-0000-0000-0000-000000000002',
          todoId: 'dddddddd-0000-0000-0000-000000000001',
        }),
      ],
    }
    primeRequestContext(store)
    setUnified(false)

    const { status, body } = await callRoute('?page=1&pageSize=50')

    expect(status).toBe(200)
    expect(body.total).toBe(2)
    expect(body.items.map((item) => item.todoSource).sort()).toEqual([
      CUSTOMER_INTERACTION_TASK_SOURCE,
      EXAMPLE_TODO_SOURCE,
    ])
  })

  it('excludes soft-deleted canonical tasks and still suppresses their legacy row', async () => {
    const deletedBridgeId = 'bbbbbbbb-0000-0000-0000-000000000002'
    const store: FakeStore = {
      interactions: [
        makeInteraction({
          id: deletedBridgeId,
          title: 'Deleted bridged task',
          source: CUSTOMER_INTERACTION_TODO_ADAPTER_SOURCE,
          deletedAt: new Date('2026-08-04T10:00:00.000Z'),
        }),
        makeInteraction({
          id: 'aaaaaaaa-0000-0000-0000-000000000005',
          title: 'Deleted source-less task',
          deletedAt: new Date('2026-08-04T11:00:00.000Z'),
        }),
        makeInteraction({ id: 'aaaaaaaa-0000-0000-0000-000000000006', title: 'Live task' }),
      ],
      links: [makeTodoLink({ id: 'cccccccc-0000-0000-0000-000000000003', todoId: deletedBridgeId })],
    }
    primeRequestContext(store)
    setUnified(false)

    const { status, body } = await callRoute('?page=1&pageSize=50')

    expect(status).toBe(200)
    expect(body.total).toBe(1)
    expect(body.items[0]).toMatchObject({ todoTitle: 'Live task' })
  })

  it('returns the source-less canonical task in unified mode', async () => {
    const store: FakeStore = {
      interactions: [
        makeInteraction({ id: 'aaaaaaaa-0000-0000-0000-000000000007', title: 'Unified task' }),
      ],
      links: [
        makeTodoLink({
          id: 'cccccccc-0000-0000-0000-000000000004',
          todoId: 'dddddddd-0000-0000-0000-000000000002',
        }),
      ],
    }
    const { em } = primeRequestContext(store)
    setUnified(true)

    const { status, body } = await callRoute('?page=1&pageSize=50')

    expect(status).toBe(200)
    expect(body.total).toBe(1)
    expect(body.items[0]).toMatchObject({ todoTitle: 'Unified task' })
    for (const where of canonicalWhereClauses(em)) {
      expect(where).not.toHaveProperty('source')
    }
  })

  it('scopes the canonical read to the tenant and the allowed organizations', async () => {
    const store: FakeStore = {
      interactions: [
        makeInteraction({ id: 'aaaaaaaa-0000-0000-0000-000000000008', title: 'In scope' }),
        makeInteraction({
          id: 'aaaaaaaa-0000-0000-0000-000000000009',
          title: 'Other organization',
          organizationId: OTHER_ORG,
        }),
        makeInteraction({
          id: 'aaaaaaaa-0000-0000-0000-00000000000a',
          title: 'Other tenant',
          tenantId: OTHER_TENANT,
        }),
        makeInteraction({
          id: 'aaaaaaaa-0000-0000-0000-00000000000b',
          title: 'Not a task',
          interactionType: 'note',
        }),
      ],
      links: [],
    }
    const { em } = primeRequestContext(store)
    setUnified(false)

    const { status, body } = await callRoute('?page=1&pageSize=50')

    expect(status).toBe(200)
    expect(body.items).toHaveLength(1)
    expect(body.items[0]).toMatchObject({ todoTitle: 'In scope' })
    for (const where of canonicalWhereClauses(em)) {
      expect(where).toMatchObject({
        tenantId: TENANT,
        interactionType: 'task',
        organizationId: { $in: [ORG] },
      })
    }
  })

  it('applies search and pagination to the corrected merged set', async () => {
    const store: FakeStore = {
      interactions: [
        makeInteraction({
          id: 'aaaaaaaa-0000-0000-0000-00000000000c',
          title: 'Invoice follow-up one',
          createdAt: new Date('2026-08-05T10:00:00.000Z'),
        }),
        makeInteraction({
          id: 'aaaaaaaa-0000-0000-0000-00000000000d',
          title: 'Invoice follow-up two',
          createdAt: new Date('2026-08-05T09:00:00.000Z'),
        }),
        makeInteraction({
          id: 'aaaaaaaa-0000-0000-0000-00000000000e',
          title: 'Invoice follow-up three',
          createdAt: new Date('2026-08-05T08:00:00.000Z'),
        }),
        makeInteraction({
          id: 'aaaaaaaa-0000-0000-0000-00000000000f',
          title: 'Unrelated task',
          createdAt: new Date('2026-08-05T07:00:00.000Z'),
        }),
      ],
      links: [],
    }
    primeRequestContext(store)
    setUnified(false)

    const first = await callRoute('?page=1&pageSize=2&search=invoice')
    expect(first.status).toBe(200)
    expect(first.body).toMatchObject({ total: 3, page: 1, pageSize: 2, totalPages: 2 })
    expect(first.body.items.map((item) => item.todoTitle)).toEqual([
      'Invoice follow-up one',
      'Invoice follow-up two',
    ])

    const second = await callRoute('?page=2&pageSize=2&search=invoice')
    expect(second.body.items.map((item) => item.todoTitle)).toEqual([
      'Invoice follow-up three',
    ])
  })

  it('counts and pages matches beyond the compatibility fetch cap in both sources', async () => {
    const recent = new Date('2026-08-06T10:00:00.000Z')
    const oldest = new Date('2026-07-01T10:00:00.000Z')
    const legacyId = 'cccccccc-0000-0000-0000-000000000001'
    const canonicalId = 'aaaaaaaa-0000-0000-0000-000000000001'
    const nextCanonicalId = 'aaaaaaaa-0000-0000-0000-000000000002'
    const deletedBridgeId = 'bbbbbbbb-0000-0000-0000-000000000000'
    const otherTenantTodoId = 'eeeeeeee-0000-0000-0000-000000000000'
    const fillers = Array.from({ length: 2001 }, (_, index) =>
      (index + 1).toString(16).padStart(12, '0'),
    )
    const store: FakeStore = {
      interactions: [
        ...fillers.map((suffix) => makeInteraction({
          id: `11111111-0000-0000-0000-${suffix}`,
          createdAt: recent,
        })),
        ...fillers.slice(-100).map((suffix) => makeInteraction({
          id: `33333333-0000-0000-0000-${suffix}`,
          deletedAt: recent,
          createdAt: oldest,
        })),
        makeInteraction({ id: canonicalId, title: 'Canonical 0000', createdAt: oldest }),
        makeInteraction({ id: nextCanonicalId, title: 'Second canonical 0000', createdAt: oldest }),
        makeInteraction({ id: deletedBridgeId, deletedAt: recent, createdAt: oldest }),
        makeInteraction({ id: otherTenantTodoId, tenantId: OTHER_TENANT, title: 'Other tenant 0000' }),
      ],
      links: [
        ...fillers.map((suffix) => makeTodoLink({
          id: `22222222-0000-0000-0000-${suffix}`,
          todoId: `33333333-0000-0000-0000-${suffix}`,
          createdAt: recent,
        })),
        makeTodoLink({ id: legacyId, todoId: otherTenantTodoId, createdAt: oldest }),
        makeTodoLink({ id: 'cccccccc-0000-0000-0000-000000000002', todoId: deletedBridgeId, createdAt: recent }),
        makeTodoLink({
          id: 'cccccccc-0000-0000-0000-000000000003',
          todoId: 'ffffffff-0000-0000-0000-000000000000',
          organizationId: OTHER_ORG,
        }),
      ],
    }
    const { queryEngine } = primeRequestContext(store)
    setUnified(false)

    const first = await callRoute(`?entityId=${PERSON}&pageSize=2&search=0000`)
    const second = await callRoute(`?entityId=${PERSON}&page=2&pageSize=2&search=0000`)
    const pastEnd = await callRoute(`?entityId=${PERSON}&page=3&pageSize=2&search=0000`)
    const exported = await callRoute(`?entityId=${PERSON}&all=true&search=0000`)

    expect(first.status).toBe(200)
    expect(first.body).toMatchObject({ total: 3, page: 1, pageSize: 2, totalPages: 2 })
    expect(first.body.items.map(({ id }) => id)).toEqual([legacyId, nextCanonicalId])
    expect(second.body).toMatchObject({ total: 3, page: 2, pageSize: 2, totalPages: 2 })
    expect(second.body.items.map(({ id }) => id)).toEqual([canonicalId])
    expect(pastEnd.body).toMatchObject({ total: 3, items: [] })
    expect(exported.body).toMatchObject({ total: 3, page: 1, pageSize: 3, totalPages: 1 })
    expect(exported.body.items.map(({ id }) => id)).toEqual([legacyId, nextCanonicalId, canonicalId])
    expect(queryEngine.query.mock.calls.every(([, options]) => options.page.pageSize <= 100)).toBe(true)
  })

  it('returns the whole corrected set for all=true exports', async () => {
    const store: FakeStore = {
      interactions: [
        makeInteraction({ id: 'aaaaaaaa-0000-0000-0000-000000000010', title: 'Export one' }),
        makeInteraction({
          id: 'aaaaaaaa-0000-0000-0000-000000000011',
          title: 'Export two',
          createdAt: new Date('2026-08-06T10:00:00.000Z'),
        }),
      ],
      links: [
        makeTodoLink({
          id: 'cccccccc-0000-0000-0000-000000000005',
          todoId: 'dddddddd-0000-0000-0000-000000000003',
        }),
      ],
    }
    primeRequestContext(store)
    setUnified(false)

    const { status, body } = await callRoute('?all=true')

    expect(status).toBe(200)
    expect(body).toMatchObject({ total: 3, page: 1, pageSize: 3, totalPages: 1 })
    expect(body.items).toHaveLength(3)
  })

  it('pushes record ACL predicates down before COUNT(*) and OFFSET/LIMIT in compatibility mode', async () => {
    const DENIED_CUSTOMER = '00000000-0000-4000-8000-000000000012'
    const deniedCanonicalId = 'aaaaaaaa-0000-0000-0000-000000000012'
    const deniedParentCanonicalId = 'aaaaaaaa-0000-0000-0000-000000000013'
    const keptCanonicalId = 'aaaaaaaa-0000-0000-0000-000000000014'
    const unlinkedCanonicalId = 'aaaaaaaa-0000-0000-0000-000000000015'
    const keptLegacyTodoId = 'dddddddd-0000-0000-0000-000000000004'
    const deniedParentLegacyTodoId = 'dddddddd-0000-0000-0000-000000000005'
    const store: FakeStore = {
      interactions: [
        makeInteraction({
          id: deniedCanonicalId,
          title: 'Denied canonical task',
          createdAt: new Date('2026-08-07T10:00:00.000Z'),
        }),
        makeInteraction({
          id: deniedParentCanonicalId,
          title: 'Task owned by a denied customer',
          entity: DENIED_CUSTOMER,
          createdAt: new Date('2026-08-07T09:30:00.000Z'),
        }),
        makeInteraction({
          id: keptCanonicalId,
          title: 'Kept canonical task',
          createdAt: new Date('2026-08-07T09:00:00.000Z'),
        }),
        makeInteraction({
          id: unlinkedCanonicalId,
          title: 'Unlinked canonical task',
          entity: null,
          createdAt: new Date('2026-08-07T08:30:00.000Z'),
        }),
      ],
      links: [
        makeTodoLink({
          id: 'cccccccc-0000-0000-0000-000000000006',
          todoId: keptLegacyTodoId,
          entity: COMPANY,
          createdAt: new Date('2026-08-07T08:00:00.000Z'),
        }),
        makeTodoLink({
          id: 'cccccccc-0000-0000-0000-000000000007',
          todoId: deniedParentLegacyTodoId,
          entity: DENIED_CUSTOMER,
          createdAt: new Date('2026-08-07T07:00:00.000Z'),
        }),
      ],
    }
    const { em } = primeRequestContext(store)
    setUnified(false)
    mockReadGuard = {
      isActive: true,
      ormScope: async () => ({ kind: 'rows' }),
      filterIds: async (entityId, ids) => {
        if (entityId === 'customers:customer_interaction') {
          return ids.filter((id) => id !== deniedCanonicalId)
        }
        if (entityId === 'customers:customer_entity') {
          return ids.filter((id) => id !== DENIED_CUSTOMER)
        }
        return [...ids]
      },
      rowPredicate: async (entityId, alias) => {
        if (entityId === 'customers:customer_interaction') {
          return sql<SqlBool>`${sql.ref(`${alias}.id`)} != ${deniedCanonicalId}`
        }
        if (entityId === 'customers:customer_entity') {
          return sql<SqlBool>`${sql.ref(`${alias}.id`)} != ${DENIED_CUSTOMER}`
        }
        return null
      },
    }

    const first = await callRoute('?page=1&pageSize=2')

    expect(first.status).toBe(200)
    expect(first.body.total).toBe(3)
    expect(first.body.totalPages).toBe(2)
    expect(first.body.items.map((item) => item.todoId)).toEqual([keptCanonicalId, unlinkedCanonicalId])

    const second = await callRoute('?page=2&pageSize=2')
    expect(second.body.total).toBe(3)
    expect(second.body.items.map((item) => item.todoId)).toEqual([keptLegacyTodoId])

    expect(em.kyselyQueries.length).toBeGreaterThanOrEqual(2)
    for (const query of em.kyselyQueries) {
      expect(query.sql).toContain('"task"."id" != $')
      expect(query.sql).toContain('"customer_entities" as "parent_customer"')
      expect(query.sql).toContain('"task"."entity_id" is null')
    }
  })

  it('filters hidden tasks before counting and slicing in search and unified modes', async () => {
    const DENIED_CUSTOMER = '00000000-0000-4000-8000-000000000012'
    const deniedCanonicalId = 'aaaaaaaa-0000-0000-0000-000000000031'
    const deniedParentCanonicalId = 'aaaaaaaa-0000-0000-0000-000000000032'
    const readableFirstId = 'aaaaaaaa-0000-0000-0000-000000000033'
    const readableSecondId = 'aaaaaaaa-0000-0000-0000-000000000034'
    const store: FakeStore = {
      interactions: [
        makeInteraction({
          id: deniedCanonicalId,
          title: 'Followup alpha',
          createdAt: new Date('2026-08-08T12:00:00.000Z'),
        }),
        makeInteraction({
          id: readableFirstId,
          title: 'Followup beta',
          createdAt: new Date('2026-08-08T11:00:00.000Z'),
        }),
        makeInteraction({
          id: deniedParentCanonicalId,
          title: 'Followup gamma',
          entity: DENIED_CUSTOMER,
          createdAt: new Date('2026-08-08T10:00:00.000Z'),
        }),
        makeInteraction({
          id: readableSecondId,
          title: 'Followup delta',
          entity: null,
          createdAt: new Date('2026-08-08T09:00:00.000Z'),
        }),
      ],
      links: [],
    }
    const { em } = primeRequestContext(store)
    mockReadGuard = {
      isActive: true,
      ormScope: async () => ({ kind: 'rows' }),
      filterIds: async (entityId, ids) => {
        if (entityId === 'customers:customer_interaction') {
          return ids.filter((id) => id !== deniedCanonicalId)
        }
        if (entityId === 'customers:customer_entity') {
          return ids.filter((id) => id !== DENIED_CUSTOMER)
        }
        return [...ids]
      },
      filterRows: async (entityId, rows, getId) => {
        const ids = rows.map((row) => String(getId(row)))
        const allowed = new Set(await mockReadGuard!.filterIds(entityId, ids))
        return rows.filter((row) => allowed.has(String(getId(row))))
      },
      rowPredicate: async (entityId, alias) => {
        const deniedId = entityId === 'customers:customer_interaction' ? deniedCanonicalId : DENIED_CUSTOMER
        return sql<SqlBool>`${sql.ref(`${alias}.id`)} != ${deniedId}`
      },
    }

    // Search path (compat mode): page 1 of size 1 must NOT be empty and total must NOT leak hidden page-2 rows
    setUnified(false)
    const searchPage1 = await callRoute('?page=1&pageSize=1&search=followup')
    expect(searchPage1.status).toBe(200)
    expect(searchPage1.body).toMatchObject({ total: 2, page: 1, pageSize: 1, totalPages: 2 })
    expect(searchPage1.body.items.map((item) => item.todoId)).toEqual([readableFirstId])

    const searchPage2 = await callRoute('?page=2&pageSize=1&search=followup')
    expect(searchPage2.body).toMatchObject({ total: 2, page: 2, pageSize: 1, totalPages: 2 })
    expect(searchPage2.body.items.map((item) => item.todoId)).toEqual([readableSecondId])

    // Unified path: page 1 of size 1 must filter both interaction and parent customer before counting/slicing
    setUnified(true)
    const unifiedPage1 = await callRoute('?page=1&pageSize=1')
    expect(unifiedPage1.status).toBe(200)
    expect(unifiedPage1.body).toMatchObject({ total: 2, page: 1, pageSize: 1, totalPages: 2 })
    expect(unifiedPage1.body.items.map((item) => item.todoId)).toEqual([readableFirstId])

    const unifiedPage2 = await callRoute('?page=2&pageSize=1')
    expect(unifiedPage2.body).toMatchObject({ total: 2, page: 2, pageSize: 1, totalPages: 2 })
    expect(unifiedPage2.body.items.map((item) => item.todoId)).toEqual([readableSecondId])
    expect(em.findAndCount).toHaveBeenLastCalledWith(
      CustomerInteraction,
      expect.anything(),
      expect.objectContaining({ limit: 1, offset: 1 }),
    )
  })

  describe('compatibility mode beyond the merge fetch window', () => {
    const minute = 60_000
    const newest = new Date('2026-11-01T00:00:00.000Z').getTime()
    const uuid = (prefix: string, index: number) => `${prefix}-0000-0000-0000-${String(index).padStart(12, '0')}`

    it('reports the real total and returns the requested page for 2,500 legacy links', async () => {
      const links = Array.from({ length: 2500 }, (_, index) =>
        makeTodoLink({
          id: uuid('cccccccc', index),
          todoId: uuid('dddddddd', index),
          createdAt: new Date(newest - index * minute),
        }),
      )
      primeRequestContext({ interactions: [], links })
      setUnified(false)

      const middle = await callRoute('?page=19&pageSize=100')
      expect(middle.status).toBe(200)
      expect(middle.body).toMatchObject({ total: 2500, page: 19, pageSize: 100, totalPages: 25 })
      expect(middle.body.items.map((item) => item.id)).toEqual(links.slice(1800, 1900).map((link) => link.id))

      const last = await callRoute('?page=25&pageSize=100')
      expect(last.body.items.map((item) => item.id)).toEqual(links.slice(2400).map((link) => link.id))
    })

    it('truncates fractional page and pageSize the same way the in-memory slice did', async () => {
      const links = Array.from({ length: 12 }, (_, index) =>
        makeTodoLink({
          id: uuid('cccccccc', index),
          todoId: uuid('dddddddd', index),
          createdAt: new Date(newest - index * minute),
        }),
      )
      primeRequestContext({ interactions: [], links })
      setUnified(false)

      for (const [page, pageSize] of [[1, 2.5], [2, 2.5], [1.5, 3], [2.5, 3.5]]) {
        const start = (page - 1) * pageSize
        const response = await callRoute(`?page=${page}&pageSize=${pageSize}`)
        expect(response.status).toBe(200)
        expect(response.body).toMatchObject({ total: 12, page, pageSize })
        expect(response.body.items.map((item) => item.id)).toEqual(
          links.slice(start, start + pageSize).map((link) => link.id),
        )
      }
    })

    it('lists a bridged legacy link once when the link is newer than its task', async () => {
      const bridgedTodoId = uuid('bbbbbbbb', 1)
      const interactions = [
        ...Array.from({ length: 120 }, (_, index) =>
          makeInteraction({
            id: uuid('aaaaaaaa', index),
            createdAt: new Date(newest - index * minute),
          }),
        ),
        makeInteraction({
          id: bridgedTodoId,
          title: 'Bridged legacy task',
          source: CUSTOMER_INTERACTION_TODO_ADAPTER_SOURCE,
          createdAt: new Date(newest - 500 * minute),
        }),
      ]
      const links = [
        makeTodoLink({
          id: uuid('cccccccc', 1),
          todoId: bridgedTodoId,
          createdAt: new Date(newest + minute),
        }),
      ]
      primeRequestContext({ interactions, links })
      setUnified(false)

      const pages = await Promise.all([1, 2, 3].map((page) => callRoute(`?page=${page}&pageSize=50`)))
      const bridged = pages.flatMap(({ body }) => body.items.filter((item) => item.todoId === bridgedTodoId))

      expect(bridged).toHaveLength(1)
      expect(bridged[0]?.todoSource).toBe(CUSTOMER_INTERACTION_TASK_SOURCE)
      expect(pages.map(({ body }) => body.total)).toEqual([121, 121, 121])
    })
  })
})
