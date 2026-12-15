import { ZodError } from 'zod'
import { testScope } from '@open-mercato/shared/lib/testing/readScope'
import type { ReadScopeData } from '@open-mercato/shared/lib/auth/readScope'
import { ActionLogService } from '../actionLogService'

const tenantId = '11111111-1111-4111-8111-111111111111'
const orgA = '22222222-2222-4222-8222-222222222222'
const orgB = '33333333-3333-4333-8333-333333333333'

type RecordedQuery = { wheres: unknown[][] }

function buildService(options: { rows?: Array<{ id: string }>; total?: number } = {}) {
  const queries: RecordedQuery[] = []
  const rows = options.rows ?? []
  const selectFrom = jest.fn(() => {
    const recorded: RecordedQuery = { wheres: [] }
    queries.push(recorded)
    const builder: Record<string, unknown> = {}
    for (const method of ['selectAll', 'select', 'clearSelect', 'clearOrderBy', 'orderBy', 'limit', 'offset', 'leftJoin']) {
      builder[method] = () => builder
    }
    builder.where = (...args: unknown[]) => {
      recorded.wheres.push(args)
      return builder
    }
    builder.execute = async () => rows
    builder.executeTakeFirst = async () => ({ count: String(options.total ?? rows.length) })
    return builder
  })
  const find = jest.fn(async () => rows.map((row) => ({ ...row })))
  const decryptEntityPayload = jest.fn(async (_entityId: string, payload: Record<string, unknown>) => payload)
  const encryption = { isEnabled: () => true, getDek: async () => null, decryptEntityPayload }
  const service = new ActionLogService({ getKysely: () => ({ selectFrom }), find } as never, encryption as never)
  return { service, queries, selectFrom, find, decryptEntityPayload }
}

function scopePredicates(query: RecordedQuery): unknown[][] {
  return query.wheres.filter((args) => args[0] === 'action_logs.tenant_id' || args[0] === 'action_logs.organization_id')
}

const scopeKinds: Array<[string, ReadScopeData, unknown[][]]> = [
  ['tenant + all', { kind: 'tenant', tenantId, organizations: { kind: 'all' } }, [['action_logs.tenant_id', '=', tenantId]]],
  [
    'tenant + one organization',
    { kind: 'tenant', tenantId, organizations: { kind: 'some', ids: [orgA] } },
    [['action_logs.tenant_id', '=', tenantId], ['action_logs.organization_id', '=', orgA]],
  ],
  [
    'tenant + several organizations',
    { kind: 'tenant', tenantId, organizations: { kind: 'some', ids: [orgA, orgB] } },
    [['action_logs.tenant_id', '=', tenantId], ['action_logs.organization_id', 'in', [orgA, orgB]]],
  ],
  ['allTenants + all', { kind: 'allTenants', organizations: { kind: 'all' } }, []],
  [
    'allTenants + one organization',
    { kind: 'allTenants', organizations: { kind: 'some', ids: [orgA] } },
    [['action_logs.organization_id', '=', orgA]],
  ],
]

describe('ActionLogService.listScoped', () => {
  it.each(scopeKinds)('applies the %s scope to both the entry query and the count query', async (_label, data, expected) => {
    const { service, queries } = buildService({ rows: [{ id: 'log-1' }] })

    const result = await service.listScoped(testScope(data), { page: 1, pageSize: 10 })

    expect(queries).toHaveLength(2)
    for (const query of queries) expect(scopePredicates(query)).toEqual(expected)
    expect(result.total).toBe(1)
    expect(result.items.map((entry) => entry.id)).toEqual(['log-1'])
  })

  it('returns an empty page for none without querying or decrypting anything', async () => {
    const { service, selectFrom, find, decryptEntityPayload } = buildService({ rows: [{ id: 'log-1' }] })

    const result = await service.listScoped(testScope({ kind: 'none' }), { page: 2, pageSize: 25 })

    expect(result).toEqual({ items: [], total: 0, page: 2, pageSize: 25, totalPages: 1 })
    expect(selectFrom).not.toHaveBeenCalled()
    expect(find).not.toHaveBeenCalled()
    expect(decryptEntityPayload).not.toHaveBeenCalled()
  })

  it('keeps the filters it is given on top of the scope', async () => {
    const { service, queries } = buildService()
    const actorUserId = '44444444-4444-4444-8444-444444444444'

    await service.listScoped(testScope({ kind: 'tenant', tenantId, organizations: { kind: 'all' } }), { actorUserId, resourceKind: 'product' })

    expect(queries[0].wheres).toContainEqual(['action_logs.actor_user_id', '=', actorUserId])
    expect(queries[0].wheres).toContainEqual(['action_logs.resource_kind', '=', 'product'])
  })

  it('cannot be widened by tenant or organization keys smuggled into the filters', async () => {
    const { service, queries } = buildService()
    const smuggled = { tenantId: orgB, organizationId: orgB } as Record<string, unknown>

    await service.listScoped(testScope({ kind: 'tenant', tenantId, organizations: { kind: 'some', ids: [orgA] } }), smuggled)

    expect(scopePredicates(queries[0])).toEqual([
      ['action_logs.tenant_id', '=', tenantId],
      ['action_logs.organization_id', '=', orgA],
    ])
  })

  it('rejects a non-UUID organization id with the same ZodError path as list', async () => {
    const { service, selectFrom } = buildService()
    const scope = testScope({ kind: 'tenant', tenantId, organizations: { kind: 'some', ids: ['not-a-uuid'] } })

    const error = await service.listScoped(scope).catch((err: unknown) => err)

    expect(error).toBeInstanceOf(ZodError)
    expect((error as ZodError).issues.map((issue) => issue.path)).toEqual([['organizationId']])
    expect(selectFrom).not.toHaveBeenCalled()
    const legacy = await service.list({ tenantId, organizationId: 'not-a-uuid' }).catch((err: unknown) => err)
    expect((legacy as ZodError).issues.map((issue) => issue.path)).toEqual([['organizationId']])
  })

  it('rejects a non-UUID tenant id with the tenantId path', async () => {
    const { service } = buildService()
    const scope = testScope({ kind: 'tenant', tenantId: 'not-a-uuid', organizations: { kind: 'all' } })

    const error = await service.listScoped(scope).catch((err: unknown) => err)

    expect((error as ZodError).issues.map((issue) => issue.path)).toEqual([['tenantId']])
  })

  it('validates every organization id of a multi-organization scope', async () => {
    const { service, selectFrom } = buildService()
    const scope = testScope({ kind: 'tenant', tenantId, organizations: { kind: 'some', ids: [orgA, 'not-a-uuid'] } })

    const error = await service.listScoped(scope).catch((err: unknown) => err)

    expect(error).toBeInstanceOf(ZodError)
    expect((error as ZodError).issues.map((issue) => issue.path)).toEqual([['organizationId']])
    expect(selectFrom).not.toHaveBeenCalled()
  })
})

describe('ActionLogService.countScoped', () => {
  it.each(scopeKinds)('counts inside the %s scope', async (_label, data, expected) => {
    const { service, queries } = buildService({ total: 7 })

    await expect(service.countScoped(testScope(data))).resolves.toBe(7)

    expect(queries).toHaveLength(1)
    expect(scopePredicates(queries[0])).toEqual(expected)
  })

  it('returns 0 for none without querying', async () => {
    const { service, selectFrom } = buildService({ total: 7 })

    await expect(service.countScoped(testScope({ kind: 'none' }))).resolves.toBe(0)
    expect(selectFrom).not.toHaveBeenCalled()
  })
})

describe('ActionLogService.list and count (deprecated) keep their optional-id behavior', () => {
  const cases: Array<[string, Record<string, unknown>, unknown[][]]> = [
    ['no tenant and no organization', {}, []],
    ['tenant only', { tenantId }, [['action_logs.tenant_id', '=', tenantId]]],
    ['organization only', { organizationId: orgA }, [['action_logs.organization_id', '=', orgA]]],
    [
      'tenant and organization',
      { tenantId, organizationId: orgA },
      [['action_logs.tenant_id', '=', tenantId], ['action_logs.organization_id', '=', orgA]],
    ],
  ]

  it.each(cases)('list with %s', async (_label, query, expected) => {
    const { service, queries } = buildService()

    await service.list(query)

    expect(queries).toHaveLength(2)
    for (const recorded of queries) expect(scopePredicates(recorded)).toEqual(expected)
  })

  it.each(cases)('count with %s', async (_label, query, expected) => {
    const { service, queries } = buildService({ total: 3 })

    await expect(service.count(query)).resolves.toBe(3)
    expect(scopePredicates(queries[0])).toEqual(expected)
  })
})

describe('ActionLogService.list keeps calling count for pagination totals', () => {
  it('uses a subclass count override as the total of the deprecated list', async () => {
    class CountingActionLogService extends ActionLogService {
      override async count() {
        return 42
      }
    }
    const queries: RecordedQuery[] = []
    const selectFrom = jest.fn(() => {
      const recorded: RecordedQuery = { wheres: [] }
      queries.push(recorded)
      const builder: Record<string, unknown> = {}
      for (const method of ['selectAll', 'select', 'orderBy', 'limit', 'offset']) builder[method] = () => builder
      builder.where = (...args: unknown[]) => {
        recorded.wheres.push(args)
        return builder
      }
      builder.execute = async () => []
      return builder
    })
    const service = new CountingActionLogService({ getKysely: () => ({ selectFrom }) } as never)

    const result = await service.list({ tenantId, pageSize: 10 })

    expect(result.total).toBe(42)
    expect(result.totalPages).toBe(5)
    expect(queries).toHaveLength(1)
  })

  it('does not consult count from listScoped', async () => {
    const { service } = buildService({ total: 3 })
    const count = jest.spyOn(ActionLogService.prototype, 'count')

    const result = await service.listScoped(testScope({ kind: 'tenant', tenantId, organizations: { kind: 'all' } }))

    expect(result.total).toBe(3)
    expect(count).not.toHaveBeenCalled()
    count.mockRestore()
  })
})
