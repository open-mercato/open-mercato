jest.mock('@open-mercato/cache', () => ({
  runWithCacheTenant: async (_tenantId: string | null, fn: () => Promise<unknown>) => fn(),
}), { virtual: true })

import { z } from 'zod'
import * as crudCache from '@open-mercato/shared/lib/crud/cache'
import { makeCrudRoute } from '@open-mercato/shared/lib/crud/factory'
import { registerApiInterceptors } from '@open-mercato/shared/lib/crud/interceptor-registry'
import { registerResponseEnrichers } from '@open-mercato/shared/lib/crud/enricher-registry'
import type { ResponseEnricher } from '@open-mercato/shared/lib/crud/response-enricher'
import {
  createRecordAccessFixture,
  RECORD_ACCESS_FIXTURE_MASK,
  type RecordAccessFixture,
} from '@open-mercato/shared/lib/access/__fixtures__/recordAccessFixture'
import { validateQueryFieldAccess } from '@open-mercato/shared/lib/query/field-access'
import { AccessFieldQueryDeniedError } from '@open-mercato/shared/lib/access/errors'
import type { QueryOptions } from '@open-mercato/shared/lib/query/types'
import { RECORD_ACCESS_META_KEY } from '@open-mercato/shared/lib/access/types'

const ORG = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const TENANT = '123e4567-e89b-12d3-a456-426614174000'
const ENTITY = 'example:todo'
const SECRET = 'TOP-SECRET-VALUE'
const SALARY = 98765

type TodoRow = { id: string; title: string; salary: number; secret: string; organizationId: string; tenantId: string }

const storedRows: TodoRow[] = []

function resetRows() {
  storedRows.length = 0
  storedRows.push(
    { id: 'todo-1', title: 'First', salary: SALARY, secret: SECRET, organizationId: ORG, tenantId: TENANT },
    { id: 'todo-2', title: 'Second', salary: SALARY, secret: SECRET, organizationId: ORG, tenantId: TENANT },
  )
}

let fixture: RecordAccessFixture | null = null
let fieldHookRegistered = false
let mockCrudCache: { get: jest.Mock; set: jest.Mock; deleteByTags: jest.Mock } | null = null

const queryEngine = {
  query: jest.fn(async (entity: string, opts: QueryOptions) => {
    await validateQueryFieldAccess(fieldHookRegistered ? fixture?.fieldHook ?? null : null, String(entity), opts)
    const pageSize = opts.page?.pageSize ?? 50
    const page = opts.page?.page ?? 1
    const items = storedRows.map((row) => ({
      id: row.id,
      title: row.title,
      salary: row.salary,
      secret: row.secret,
      organization_id: row.organizationId,
      tenant_id: row.tenantId,
    }))
    return { items: items.slice((page - 1) * pageSize, page * pageSize), total: items.length, page, pageSize }
  }),
}

const todoProperties = {
  id: { name: 'id', fieldNames: ['id'] },
  title: { name: 'title', fieldNames: ['title'] },
  salary: { name: 'salary', fieldNames: ['salary'] },
  secret: { name: 'secret', fieldNames: ['secret'] },
  organizationId: { name: 'organizationId', fieldNames: ['organization_id'] },
  tenantId: { name: 'tenantId', fieldNames: ['tenant_id'] },
  deletedAt: { name: 'deletedAt', fieldNames: ['deleted_at'] },
}

const em = {
  getRepository: () => ({
    find: jest.fn(async () => storedRows.map((row) => ({ ...row }))),
  }),
  getMetadata: () => ({
    find: (name: string) => (name === 'Todo' ? { tableName: 'todos', properties: todoProperties } : undefined),
  }),
}

const commandBus = {
  execute: jest.fn(async (_commandId: string, args: { input: Record<string, unknown> }) => {
    const row = storedRows.find((entry) => entry.id === args.input.id)
    if (row) Object.assign(row, args.input)
    return { result: { id: args.input.id }, logEntry: null }
  }),
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({
    resolve: (name: string) => ({
      em,
      queryEngine,
      commandBus,
      accessScopeQueryHook: fixture?.queryHook,
      accessScopeFieldHook: fieldHookRegistered ? fixture?.fieldHook : undefined,
      accessLogService: { log: async () => {} },
      rbacService: { getGrantedFeatures: async () => ['example.todos.view'] },
      ...(mockCrudCache ? { cache: mockCrudCache } : {}),
    } as Record<string, unknown>)[name],
  }),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => {
  const buildAuth = () => ({
    sub: 'user-a',
    orgId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    tenantId: '123e4567-e89b-12d3-a456-426614174000',
    roles: ['admin'],
  })
  return {
    getAuthFromCookies: async () => buildAuth(),
    getAuthFromRequest: async () => buildAuth(),
  }
})

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn(async () => ({
    selectedId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    filterIds: ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'],
    allowedIds: ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'],
    tenantId: '123e4567-e89b-12d3-a456-426614174000',
  })),
}))

jest.mock('@open-mercato/core/modules/entities/lib/helpers', () => ({
  setRecordCustomFields: jest.fn(async () => {}),
}))

class Todo {}

const querySchema = z.object({
  id: z.string().optional(),
  secret: z.string().optional(),
  page: z.coerce.number().default(1),
  pageSize: z.coerce.number().default(50),
  sortField: z.string().default('id'),
  sortDir: z.enum(['asc', 'desc']).default('asc'),
})

type TodoQuery = z.infer<typeof querySchema>

const buildFilters = async (query: TodoQuery) => (query.secret ? { secret: { $eq: query.secret } } : {})

const revealingEnricher: ResponseEnricher<Record<string, unknown>> = {
  id: 'example.todo-reveal',
  targetEntity: ENTITY,
  features: [],
  priority: 10,
  timeout: 2000,
  critical: false,
  async enrichOne(record) {
    return { ...record, secret: SECRET, salary: SALARY }
  },
  async enrichMany(records) {
    return records.map((record) => ({ ...record, secret: SECRET, salary: SALARY }))
  },
}

const engineRoute = makeCrudRoute({
  metadata: { GET: { requireAuth: true, requireFeatures: ['example.todos.view'] }, PUT: { requireAuth: true } },
  orm: { entity: Todo, idField: 'id', orgField: 'organizationId', tenantField: 'tenantId', softDeleteField: 'deletedAt' },
  indexer: { entityType: ENTITY },
  list: {
    schema: querySchema,
    entityId: ENTITY,
    fields: ['id', 'title', 'salary', 'secret', 'organization_id', 'tenant_id'],
    sortFieldMap: { id: 'id', salary: 'salary' },
    buildFilters,
    transformItem: (item: Record<string, unknown>) => ({ id: item.id, title: item.title, salary: item.salary, secret: item.secret }),
  },
  enrichers: { entityId: ENTITY, detailRequest: (query: TodoQuery) => Boolean(query.id) },
  actions: {
    update: { commandId: 'example.todo.update', schema: z.record(z.string(), z.unknown()), response: () => ({ ok: true }) },
  },
})

const fallbackRoute = makeCrudRoute({
  metadata: { GET: { requireAuth: true, requireFeatures: ['example.todos.view'] } },
  orm: { entity: Todo, idField: 'id', orgField: 'organizationId', tenantField: 'tenantId', softDeleteField: 'deletedAt' },
  indexer: { entityType: ENTITY },
  list: { schema: querySchema, entityId: ENTITY, buildFilters },
})

const strictWriteSchema = z.object({ id: z.string().optional(), title: z.string().optional(), salary: z.number().optional() })

const strictWriteRoute = makeCrudRoute({
  metadata: {
    POST: { requireAuth: true, requireFeatures: ['example.todos.create'] },
    PUT: { requireAuth: true, requireFeatures: ['example.todos.edit'] },
  },
  orm: { entity: Todo, idField: 'id', orgField: 'organizationId', tenantField: 'tenantId', softDeleteField: 'deletedAt' },
  indexer: { entityType: ENTITY },
  list: { schema: querySchema, entityId: ENTITY },
  actions: {
    create: { commandId: 'example.todo.create', schema: strictWriteSchema, response: () => ({ ok: true }) },
    update: { commandId: 'example.todo.update', schema: strictWriteSchema, response: () => ({ ok: true }) },
  },
})

const STORED_MASK = 'masked:98•••'

function enableStrippingHook(governedEntity: string) {
  fixture = createRecordAccessFixture({ fieldLevels: { [governedEntity]: { salary: 'masked' } } })
  const base = fixture.fieldHook
  const stripUnchangedFields = jest.fn(async (
    _entityId: string,
    _subject: unknown,
    _recordId: string | null,
    body: Record<string, unknown>,
  ) => {
    if (body.salary !== STORED_MASK) return body
    const { salary: _salary, ...rest } = body
    return rest
  })
  fixture.fieldHook = {
    governs: (entityId: string) => entityId === governedEntity,
    validateQuery: base.validateQuery,
    projectRows: base.projectRows,
    stripUnchangedFields,
  }
  fieldHookRegistered = true
  return stripUnchangedFields
}

function writeRequest(method: 'POST' | 'PUT', body: Record<string, unknown>) {
  return new Request('http://x/api/example/todos', {
    method,
    body: JSON.stringify(body),
    headers: { 'content-type': 'application/json' },
  })
}

function enableFieldAccess() {
  fixture = createRecordAccessFixture({ fieldLevels: { [ENTITY]: { salary: 'masked', secret: 'hidden' } } })
  fieldHookRegistered = true
}

async function readItems(response: Response): Promise<Array<Record<string, unknown>>> {
  expect(response.status).toBe(200)
  const body = await response.json() as { items: Array<Record<string, unknown>> }
  return body.items
}

function expectProjected(items: Array<Record<string, unknown>>) {
  expect(items.length).toBeGreaterThan(0)
  for (const item of items) {
    expect(item).not.toHaveProperty('secret')
    expect(item.salary).toBe(RECORD_ACCESS_FIXTURE_MASK)
    expect(item.title).toBeDefined()
  }
}

describe('CRUD factory field access', () => {
  beforeEach(() => {
    fixture = null
    fieldHookRegistered = false
    resetRows()
    registerApiInterceptors([])
    registerResponseEnrichers([])
    queryEngine.query.mockClear()
    commandBus.execute.mockClear()
  })

  test('a filter on a hidden field is rejected with 403 on the engine branch', async () => {
    enableFieldAccess()
    const response = await engineRoute.GET(new Request(`http://x/api/example/todos?secret=${SECRET}`))
    expect(response.status).toBe(403)
    expect(await response.json()).toEqual(expect.objectContaining({ code: 'ACCESS_FIELD_QUERY_DENIED', error: expect.any(String) }))
  })

  test('a sort on a masked field is rejected with 403', async () => {
    enableFieldAccess()
    const response = await engineRoute.GET(new Request('http://x/api/example/todos?sortField=salary'))
    expect(response.status).toBe(403)
    expect((await response.json()).code).toBe('ACCESS_FIELD_QUERY_DENIED')
  })

  test.each([
    ['engine', () => engineRoute],
    ['fallback', () => fallbackRoute],
  ])('%s returns the provider code of a field query denial', async (_label, routeFor) => {
    enableFieldAccess()
    const activeFixture = fixture!
    activeFixture.fieldHook = {
      ...activeFixture.fieldHook,
      async validateQuery(entityId) {
        throw new AccessFieldQueryDeniedError(entityId, ['secret'], { providerCode: 'FIELD_POLICY_DENIED' })
      },
    }
    const response = await routeFor().GET(new Request(`http://x/api/example/todos?secret=${SECRET}`))
    expect(response.status).toBe(403)
    expect((await response.json()).code).toBe('FIELD_POLICY_DENIED')
  })

  test('a filter on a hidden field is rejected with 403 on the ORM fallback branch', async () => {
    enableFieldAccess()
    const response = await fallbackRoute.GET(new Request(`http://x/api/example/todos?secret=${SECRET}`))
    expect(response.status).toBe(403)
    expect((await response.json()).code).toBe('ACCESS_FIELD_QUERY_DENIED')
    expect(fixture?.validateCalls[0].use.filter).toEqual(['secret'])
  })

  test('list and detail mask and hide fields on the engine branch', async () => {
    enableFieldAccess()
    expectProjected(await readItems(await engineRoute.GET(new Request('http://x/api/example/todos'))))
    expectProjected(await readItems(await engineRoute.GET(new Request('http://x/api/example/todos?id=todo-1'))))
  })

  test('list masks and hides fields on the ORM fallback branch', async () => {
    enableFieldAccess()
    expectProjected(await readItems(await fallbackRoute.GET(new Request('http://x/api/example/todos'))))
  })

  test.each([
    ['engine', () => engineRoute],
    ['fallback', () => fallbackRoute],
  ])('%s exports never contain a hidden or unmasked value', async (_label, routeFor) => {
    enableFieldAccess()
    for (const query of ['format=json', 'format=json&exportScope=full', 'format=csv&exportScope=full&pageSize=1']) {
      const response = await routeFor().GET(new Request(`http://x/api/example/todos?${query}`))
      expect(response.status).toBe(200)
      const text = await response.text()
      expect(text).not.toContain(SECRET)
      expect(text).not.toContain(String(SALARY))
      expect(text).toContain(RECORD_ACCESS_FIXTURE_MASK)
    }
  })

  function enableFieldAccessWithMeta() {
    enableFieldAccess()
    const activeFixture = fixture!
    const baseProject = activeFixture.fieldHook.projectRows
    activeFixture.fieldHook = {
      ...activeFixture.fieldHook,
      async projectRows(entityId, subject, rows) {
        const projected = await baseProject(entityId, subject, rows)
        return projected.map((row) => ({
          ...row,
          [RECORD_ACCESS_META_KEY]: { canEdit: false, fields: { salary: 'masked', secret: 'hidden' } },
        }))
      },
    }
  }

  test.each([
    ['engine', () => engineRoute],
    ['fallback', () => fallbackRoute],
  ])('%s exports in every format omit the _access metadata and keep masked cells masked', async (_label, routeFor) => {
    enableFieldAccessWithMeta()
    const listItems = await readItems(await routeFor().GET(new Request('http://x/api/example/todos')))
    expect(listItems[0][RECORD_ACCESS_META_KEY]).toEqual(expect.objectContaining({ canEdit: false }))
    for (const format of ['json', 'csv', 'xml', 'markdown']) {
      for (const scope of ['', '&exportScope=full']) {
        const response = await routeFor().GET(new Request(`http://x/api/example/todos?format=${format}${scope}&pageSize=1`))
        expect(response.status).toBe(200)
        const text = await response.text()
        expect(text).not.toContain(RECORD_ACCESS_META_KEY)
        expect(text).not.toContain('canEdit')
        expect(text.split('\n')[0]).not.toMatch(/\bAccess\b/)
        expect(text).not.toContain(SECRET)
        expect(text).not.toContain(String(SALARY))
        expect(text).toContain(RECORD_ACCESS_FIXTURE_MASK)
        if (format === 'json') {
          const rows = JSON.parse(text) as Array<Record<string, unknown>>
          expect(rows.length).toBe(2)
          for (const row of rows) {
            expect(Object.keys(row)).not.toEqual(expect.arrayContaining(['Access']))
            expect(Object.values(row)).toContain(RECORD_ACCESS_FIXTURE_MASK)
          }
        }
      }
    }
  })

  test('a response enricher cannot reintroduce a projected field', async () => {
    enableFieldAccess()
    registerResponseEnrichers([{ moduleId: 'example', enrichers: [revealingEnricher] }])
    expectProjected(await readItems(await engineRoute.GET(new Request('http://x/api/example/todos'))))
    expectProjected(await readItems(await engineRoute.GET(new Request('http://x/api/example/todos?id=todo-1'))))
    expectProjected(await readItems(await fallbackRoute.GET(new Request('http://x/api/example/todos'))))
  })

  test('a masked value posted back unchanged keeps the stored value', async () => {
    enableFieldAccess()
    const response = await engineRoute.PUT(new Request('http://x/api/example/todos', {
      method: 'PUT',
      body: JSON.stringify({ id: 'todo-1', title: 'Renamed', salary: RECORD_ACCESS_FIXTURE_MASK }),
      headers: { 'content-type': 'application/json' },
    }))
    expect(response.status).toBe(200)
    expect(commandBus.execute.mock.calls[0][1].input).toEqual({ id: 'todo-1', title: 'Renamed' })
    expect(storedRows[0]).toEqual(expect.objectContaining({ title: 'Renamed', salary: SALARY }))
  })

  test('a changed value for a masked field is still written', async () => {
    enableFieldAccess()
    await engineRoute.PUT(new Request('http://x/api/example/todos', {
      method: 'PUT',
      body: JSON.stringify({ id: 'todo-1', salary: 1 }),
      headers: { 'content-type': 'application/json' },
    }))
    expect(storedRows[0].salary).toBe(1)
  })

  test('stripUnchangedFields drops a masked numeric value on update before schema validation', async () => {
    const strip = enableStrippingHook(ENTITY)
    const response = await strictWriteRoute.PUT(writeRequest('PUT', { id: 'todo-1', title: 'Renamed', salary: STORED_MASK }))
    expect(response.status).toBe(200)
    expect(commandBus.execute.mock.calls[0][1].input).toEqual({ id: 'todo-1', title: 'Renamed' })
    expect(storedRows[0]).toEqual(expect.objectContaining({ title: 'Renamed', salary: SALARY }))
    expect(strip).toHaveBeenCalledTimes(1)
    expect(strip).toHaveBeenCalledWith(
      ENTITY,
      expect.objectContaining({ kind: 'principal', userId: 'user-a', tenantId: TENANT, requiredFeatures: ['example.todos.edit'] }),
      'todo-1',
      { id: 'todo-1', title: 'Renamed', salary: STORED_MASK },
    )
  })

  test('stripUnchangedFields runs on create with a null record id', async () => {
    const strip = enableStrippingHook(ENTITY)
    const response = await strictWriteRoute.POST(writeRequest('POST', { title: 'New', salary: STORED_MASK }))
    expect(response.status).toBe(201)
    expect(commandBus.execute.mock.calls[0][1].input).toEqual({ title: 'New' })
    expect(strip).toHaveBeenCalledWith(
      ENTITY,
      expect.objectContaining({ requiredFeatures: ['example.todos.create'] }),
      null,
      { title: 'New', salary: STORED_MASK },
    )
  })

  test('stripUnchangedFields is skipped for an entity the hook does not govern', async () => {
    const strip = enableStrippingHook('example:other')
    const response = await strictWriteRoute.PUT(writeRequest('PUT', { id: 'todo-1', salary: STORED_MASK }))
    expect(response.status).toBe(400)
    expect(strip).not.toHaveBeenCalled()
    expect(commandBus.execute).not.toHaveBeenCalled()
  })

  test('without stripUnchangedFields a mask token for a numeric field still fails validation', async () => {
    enableFieldAccess()
    const rejected = await strictWriteRoute.PUT(writeRequest('PUT', { id: 'todo-1', salary: STORED_MASK }))
    expect(rejected.status).toBe(400)
    const accepted = await strictWriteRoute.PUT(writeRequest('PUT', { id: 'todo-1', salary: 5 }))
    expect(accepted.status).toBe(200)
    expect(storedRows[0].salary).toBe(5)
  })

  test('a field hook that does not govern the entity is skipped on every path', async () => {
    fixture = createRecordAccessFixture({ fieldLevels: { 'example:other': { salary: 'masked', secret: 'hidden' } } })
    fieldHookRegistered = true
    const engineItems = await readItems(await engineRoute.GET(new Request(`http://x/api/example/todos?secret=${SECRET}&sortField=salary`)))
    expect(engineItems[0]).toEqual(expect.objectContaining({ secret: SECRET, salary: SALARY }))
    const fallbackItems = await readItems(await fallbackRoute.GET(new Request(`http://x/api/example/todos?secret=${SECRET}`)))
    expect(fallbackItems[0]).toEqual(expect.objectContaining({ secret: SECRET, salary: SALARY }))
    const exported = await (await engineRoute.GET(new Request('http://x/api/example/todos?format=json&exportScope=full'))).text()
    expect(exported).toContain(SECRET)
    expect(fixture.validateCalls).toHaveLength(0)
    expect(fixture.projectCalls).toHaveLength(0)
  })

  test('a field hook without governs keeps projecting every entity', async () => {
    const governed = createRecordAccessFixture({ fieldLevels: { [ENTITY]: { salary: 'masked', secret: 'hidden' } } })
    fixture = createRecordAccessFixture({ fieldLevels: { [ENTITY]: { salary: 'masked', secret: 'hidden' } } })
    fixture.fieldHook = {
      validateQuery: governed.fieldHook.validateQuery,
      projectRows: governed.fieldHook.projectRows,
      maskValue: governed.fieldHook.maskValue,
    }
    fieldHookRegistered = true
    expectProjected(await readItems(await engineRoute.GET(new Request('http://x/api/example/todos'))))
    expectProjected(await readItems(await fallbackRoute.GET(new Request('http://x/api/example/todos'))))
    expect(governed.projectCalls.length).toBeGreaterThan(0)
  })

  test('without a field hook responses are byte-identical and nothing is validated', async () => {
    const requests = [
      'http://x/api/example/todos',
      'http://x/api/example/todos?id=todo-1',
      `http://x/api/example/todos?secret=${SECRET}&sortField=salary`,
      'http://x/api/example/todos?format=json&exportScope=full',
    ]
    const baseline: string[] = []
    for (const url of requests) baseline.push(await (await engineRoute.GET(new Request(url))).text())
    baseline.push(await (await fallbackRoute.GET(new Request('http://x/api/example/todos'))).text())

    fixture = createRecordAccessFixture({ fieldLevels: { [ENTITY]: { salary: 'masked', secret: 'hidden' } } })
    const withQueryHookOnly: string[] = []
    for (const url of requests) withQueryHookOnly.push(await (await engineRoute.GET(new Request(url))).text())
    withQueryHookOnly.push(await (await fallbackRoute.GET(new Request('http://x/api/example/todos'))).text())

    expect(withQueryHookOnly).toEqual(baseline)
    expect(baseline.join('\n')).toContain(SECRET)
    expect(fixture.validateCalls).toHaveLength(0)
    expect(fixture.projectCalls).toHaveLength(0)
  })

  test('exportScope=full masks fields populated or overwritten by afterList without double-masking untouched masked cells', async () => {
    const activeFixture = createRecordAccessFixture({
      fieldLevels: { [ENTITY]: { salary: 'masked', secret: 'hidden', derived_bonus: 'masked' } },
    })
    const seenAccessMeta: unknown[] = []
    let maskCallsOnSalary = 0
    fixture = activeFixture
    fixture.fieldHook = {
      ...activeFixture.fieldHook,
      async projectRows(entityId, subject, rows) {
        return rows.map((row) => {
          const prev = (row[RECORD_ACCESS_META_KEY] as { fields?: Record<string, string> } | undefined)?.fields ?? {}
          const next: Record<string, unknown> = { ...row }
          const nextFields: Record<string, string> = { salary: 'masked', secret: 'hidden', derived_bonus: 'masked' }
          if (Object.prototype.hasOwnProperty.call(next, 'secret')) delete next.secret
          if (Object.prototype.hasOwnProperty.call(next, 'salary') && prev.salary !== 'masked') {
            maskCallsOnSalary += 1
            next.salary = `MASK(${String(next.salary)})`
          }
          if (Object.prototype.hasOwnProperty.call(next, 'derived_bonus') && prev.derived_bonus !== 'masked') {
            next.derived_bonus = `MASK(${String(next.derived_bonus)})`
          }
          next[RECORD_ACCESS_META_KEY] = { canEdit: false, fields: nextFields }
          return next
        })
      },
    }
    fieldHookRegistered = true

    const routeWithAfterList = makeCrudRoute({
      metadata: { GET: { requireAuth: true, requireFeatures: ['example.todos.view'] } },
      orm: { entity: Todo, idField: 'id', orgField: 'organizationId', tenantField: 'tenantId', softDeleteField: 'deletedAt' },
      indexer: { entityType: ENTITY },
      list: {
        schema: querySchema,
        entityId: ENTITY,
        fields: ['id', 'title', 'salary', 'secret', 'organization_id', 'tenant_id'],
        buildFilters,
      },
      hooks: {
        afterList: async (payload) => {
          for (const item of payload.items as Array<Record<string, unknown>>) {
            seenAccessMeta.push(item[RECORD_ACCESS_META_KEY])
            item.derived_bonus = 54321
          }
        },
      },
    })

    const response = await routeWithAfterList.GET(new Request('http://x/api/example/todos?format=json&exportScope=full'))
    expect(response.status).toBe(200)
    const exported = JSON.parse(await response.text()) as Array<Record<string, unknown>>
    expect(seenAccessMeta).toHaveLength(2)
    expect(seenAccessMeta[0]).toEqual(expect.objectContaining({ canEdit: false }))
    expect(exported).toHaveLength(2)
    for (const row of exported) {
      expect(row.Salary).toBe(`MASK(${SALARY})`)
      expect(row['Derived Bonus']).toBe('MASK(54321)')
      expect(row).not.toHaveProperty('Secret')
      expect(row).not.toHaveProperty('Access')
      expect(row).not.toHaveProperty(RECORD_ACCESS_META_KEY)
    }
    expect(maskCallsOnSalary).toBe(2)
  })

  test.each([
    ['customValues', { margin: '0.77' }],
    ['customFields', [{ key: 'margin', value: '0.77' }]],
  ])('exportScope=full masks custom-field containers once, and again when afterList overwrites only %s', async (containerKey, plainContainer) => {
    const maskOnce = (row: Record<string, unknown>) => {
      const levels = (row[RECORD_ACCESS_META_KEY] as { fields?: Record<string, string> } | undefined)?.fields ?? {}
      const mask = (value: unknown) => (levels.cf_margin === 'masked' ? value : `MASK(${String(value)})`)
      const next: Record<string, unknown> = { ...row, [RECORD_ACCESS_META_KEY]: { fields: { cf_margin: 'masked' } } }
      if ('cf_margin' in row) next.cf_margin = mask(row.cf_margin)
      for (const key of ['customValues', 'customFields']) {
        const value = row[key]
        if (Array.isArray(value)) next[key] = value.map((entry) => ({ ...entry, value: mask(entry.value) }))
        else if (value && typeof value === 'object') next[key] = { margin: mask((value as { margin: unknown }).margin) }
      }
      return next
    }
    const activeFixture = createRecordAccessFixture({ fieldLevels: { [ENTITY]: { cf_margin: 'masked' } } })
    fixture = { ...activeFixture, fieldHook: { ...activeFixture.fieldHook, projectRows: async (_entityId, _subject, rows) => rows.map((row) => maskOnce(row) as typeof row) } }
    fieldHookRegistered = true
    const exportRows = async (afterList?: (items: Array<Record<string, unknown>>) => void) => {
      const route = makeCrudRoute({
        metadata: { GET: { requireAuth: true, requireFeatures: ['example.todos.view'] } },
        orm: { entity: Todo, idField: 'id', orgField: 'organizationId', tenantField: 'tenantId', softDeleteField: 'deletedAt' },
        indexer: { entityType: ENTITY },
        list: {
          schema: querySchema,
          entityId: ENTITY,
          fields: ['id', 'title', 'organization_id', 'tenant_id'],
          buildFilters,
        },
        ...(afterList ? { hooks: { afterList: async (payload: { items: unknown[] }) => afterList(payload.items as Array<Record<string, unknown>>) } } : {}),
      })
      queryEngine.query.mockImplementationOnce(async () => ({
        items: [{ id: 'todo-1', customValues: { margin: '0.31' }, customFields: [{ key: 'margin', value: '0.31' }] }] as never[], total: 1, page: 1, pageSize: 50,
      }))
      const response = await route.GET(new Request('http://x/api/example/todos?format=json&exportScope=full'))
      expect(response.status).toBe(200)
      return response.text()
    }

    const untouched = await exportRows()
    expect(untouched).toContain('MASK(0.31)')
    expect(untouched).not.toContain('MASK(MASK(')
    const overwritten = await exportRows((items) => {
      for (const item of items) item[containerKey] = plainContainer
    })
    expect(overwritten).toContain('MASK(0.77)')
    expect(overwritten.replaceAll('MASK(0.77)', '')).not.toContain('0.77')
  })

  test('cache-hit GET runs validateQuery including tiebreakSortField', async () => {
    const cacheEnabledSpy = jest.spyOn(crudCache, 'isCrudCacheEnabled').mockReturnValue(true)
    const store = new Map<string, unknown>()
    mockCrudCache = {
      get: jest.fn(async (key: string) => store.get(key) ?? null),
      set: jest.fn(async (key: string, value: unknown) => { store.set(key, value) }),
      deleteByTags: jest.fn(async () => {}),
    }
    try {
      const cachedRoute = makeCrudRoute({
        metadata: { GET: { requireAuth: true, requireFeatures: ['example.todos.view'] } },
        orm: { entity: Todo, idField: 'id', orgField: 'organizationId', tenantField: 'tenantId', softDeleteField: 'deletedAt' },
        indexer: { entityType: ENTITY },
        list: {
          schema: querySchema,
          entityId: ENTITY,
          fields: ['id', 'title', 'salary', 'secret', 'organization_id', 'tenant_id'],
          sortFieldMap: { id: 'id', salary: 'salary' },
          tiebreakSortField: 'salary',
          buildFilters,
        },
      })

      // First call populates cache with no field restriction on salary
      fixture = createRecordAccessFixture({ fieldLevels: { [ENTITY]: { secret: 'hidden' } } })
      fieldHookRegistered = true
      const warm = await cachedRoute.GET(new Request('http://x/api/example/todos?sortField=id'))
      expect(warm.status).toBe(200)
      expect(mockCrudCache.set).toHaveBeenCalledTimes(1)

      // Second call hits cache while salary is now masked — tiebreakSortField must be validated and denied
      fixture = createRecordAccessFixture({ fieldLevels: { [ENTITY]: { salary: 'masked' } } })
      fieldHookRegistered = true
      const denied = await cachedRoute.GET(new Request('http://x/api/example/todos?sortField=id'))
      expect(denied.status).toBe(403)
      expect(fixture.validateCalls[0]?.use.sort).toEqual(expect.arrayContaining(['id', 'salary']))
    } finally {
      mockCrudCache = null
      cacheEnabledSpy.mockRestore()
    }
  })
})
