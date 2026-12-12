jest.mock('@open-mercato/shared/lib/encryption/customFieldValues', () => ({
  resolveTenantEncryptionService: jest.fn(() => null),
}))

import { ZodError } from 'zod'
import { testScope } from '@open-mercato/shared/lib/testing/readScope'
import type { ReadScopeData } from '@open-mercato/shared/lib/auth/readScope'
import { AccessLogService } from '../accessLogService'

const tenantId = '11111111-1111-4111-8111-111111111111'
const orgA = '22222222-2222-4222-8222-222222222222'
const orgB = '44444444-4444-4444-8444-444444444444'
const actorUserId = '55555555-5555-4555-8555-555555555555'

function makeService() {
  const findAndCount = jest.fn(async () => [[{ id: 'log-1', fieldsJson: '["email"]', contextJson: null }], 1])
  const service = new AccessLogService({ findAndCount } as never)
  return { service, findAndCount }
}

function lastWhere(findAndCount: jest.Mock): Record<string, unknown> {
  return (findAndCount.mock.calls.at(-1) as unknown[])[1] as Record<string, unknown>
}

const scopeKinds: Array<[string, ReadScopeData, Record<string, unknown>]> = [
  ['tenant + all', { kind: 'tenant', tenantId, organizations: { kind: 'all' } }, { tenantId }],
  ['tenant + one organization', { kind: 'tenant', tenantId, organizations: { kind: 'some', ids: [orgA] } }, { tenantId, organizationId: orgA }],
  [
    'tenant + several organizations',
    { kind: 'tenant', tenantId, organizations: { kind: 'some', ids: [orgA, orgB] } },
    { tenantId, organizationId: { $in: [orgA, orgB] } },
  ],
  ['allTenants + all', { kind: 'allTenants', organizations: { kind: 'all' } }, {}],
  ['allTenants + one organization', { kind: 'allTenants', organizations: { kind: 'some', ids: [orgA] } }, { organizationId: orgA }],
]

describe('AccessLogService.listScoped', () => {
  it.each(scopeKinds)('filters by the %s scope', async (_label, data, expected) => {
    const { service, findAndCount } = makeService()

    const result = await service.listScoped(testScope(data), { actorUserId, pageSize: 10, page: 2 })

    expect(lastWhere(findAndCount)).toEqual({ ...expected, deletedAt: null, actorUserId })
    expect(result.total).toBe(1)
    expect(result.items[0].fieldsJson).toEqual(['email'])
    const options = (findAndCount.mock.calls[0] as unknown[])[2] as Record<string, unknown>
    expect(options).toEqual(expect.objectContaining({ limit: 10, offset: 10 }))
  })

  it('returns an empty page for none before building any query', async () => {
    const { service, findAndCount } = makeService()

    const result = await service.listScoped(testScope({ kind: 'none' }), { pageSize: 25 })

    expect(findAndCount).not.toHaveBeenCalled()
    expect(result).toEqual({ items: [], total: 0, page: 1, pageSize: 25, totalPages: 1 })
  })

  it('cannot be widened by organization keys smuggled into the filters', async () => {
    const { service, findAndCount } = makeService()
    const smuggled = { organizationIds: [orgB], organizationId: orgB, tenantId: orgB } as Record<string, unknown>

    await service.listScoped(testScope({ kind: 'tenant', tenantId, organizations: { kind: 'some', ids: [orgA] } }), smuggled)

    expect(lastWhere(findAndCount)).toEqual({ tenantId, organizationId: orgA, deletedAt: null })
  })

  it('rejects a non-UUID organization id with the same ZodError path as list', async () => {
    const { service, findAndCount } = makeService()

    const error = await service
      .listScoped(testScope({ kind: 'tenant', tenantId, organizations: { kind: 'some', ids: ['not-a-uuid'] } }))
      .catch((err: unknown) => err)

    expect(error).toBeInstanceOf(ZodError)
    expect((error as ZodError).issues.map((issue) => issue.path)).toEqual([['organizationId']])
    expect(findAndCount).not.toHaveBeenCalled()
    const legacy = await service.list({ tenantId, organizationId: 'not-a-uuid' }).catch((err: unknown) => err)
    expect((legacy as ZodError).issues.map((issue) => issue.path)).toEqual([['organizationId']])
  })

  it('rejects a non-UUID tenant id with the tenantId path', async () => {
    const { service } = makeService()

    const error = await service
      .listScoped(testScope({ kind: 'tenant', tenantId: 'not-a-uuid', organizations: { kind: 'all' } }))
      .catch((err: unknown) => err)

    expect((error as ZodError).issues.map((issue) => issue.path)).toEqual([['tenantId']])
  })

  it('leaves the deprecated list organization handling unchanged', async () => {
    const { service, findAndCount } = makeService()

    await service.list({ tenantId, organizationIds: [orgA, orgB, orgA] })
    expect(lastWhere(findAndCount)).toEqual({ tenantId, organizationId: { $in: [orgA, orgB] }, deletedAt: null })

    await service.list({ tenantId, organizationId: orgA, organizationIds: [orgB] })
    expect(lastWhere(findAndCount)).toEqual({ tenantId, organizationId: orgA, deletedAt: null })

    const calls = findAndCount.mock.calls.length
    await expect(service.list({ tenantId, organizationIds: [] })).resolves.toEqual(
      expect.objectContaining({ items: [], total: 0 }),
    )
    expect(findAndCount.mock.calls.length).toBe(calls)
  })
})
