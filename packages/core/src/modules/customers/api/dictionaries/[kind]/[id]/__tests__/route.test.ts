jest.mock('@open-mercato/shared/lib/crud/mutation-guard-service', () => ({
  resolveCrudMutationGuardService: () => null,
}))

import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { mapDictionaryKind } from '../../../context'

const mockCommandBus = {
  execute: jest.fn(),
}

const mockRouteContext = {
  organizationId: 'org-1',
  tenantId: 'tenant-1',
  translate: (_key: string, fallback?: string) => fallback ?? _key,
  container: {
    resolve: jest.fn((token: string) => {
      if (token === 'commandBus') return mockCommandBus
      throw new Error(`Unexpected token ${token}`)
    }),
  },
  em: {
    fork: jest.fn(() => ({
      findOne: jest.fn(),
    })),
  },
  cache: undefined,
  ctx: {
    auth: { sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' },
    selectedOrganizationId: 'org-1',
    organizationIds: ['org-1'],
    container: null,
    request: null,
  },
}
mockRouteContext.ctx.container = mockRouteContext.container

jest.mock('../../../context', () => ({
  mapDictionaryKind: jest.fn(() => ({
    kind: 'person-company-roles',
    mappedKind: 'person_company_role',
  })),
  resolveDictionaryRouteContext: jest.fn(async () => mockRouteContext),
  resolveDictionaryActorId: jest.fn(() => 'user-1'),
  requireDictionaryOrganizationId: jest.requireActual('../../../context').requireDictionaryOrganizationId,
}))

jest.mock('../../../cache', () => ({
  invalidateDictionaryCache: jest.fn(async () => undefined),
}))

describe('customer dictionary entry routes', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it.each(['optimistic_lock_conflict', 'record_lock_conflict', 'record_locked'])('preserves the structured %s command conflict on PATCH', async (code) => {
    const conflictBody = {
      code,
      error: 'The record changed since it was read.',
      resourceKind: 'customers.dictionary_entry',
      resourceId: '11111111-1111-4111-8111-111111111111',
      expectedUpdatedAt: '2026-09-29T09:00:00.000Z',
      currentUpdatedAt: '2026-09-29T10:00:00.000Z',
    }
    mockCommandBus.execute.mockRejectedValue(new CrudHttpError(409, conflictBody))
    const { PATCH } = await import('../route')
    const response = await PATCH(
      new Request('http://localhost/api/customers/dictionaries/person-company-roles/11111111-1111-4111-8111-111111111111', {
        method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ label: 'Updated label' }),
      }),
      { params: { kind: 'person-company-roles', id: conflictBody.resourceId } },
    )
    expect(response.status).toBe(409)
    expect(await response.json()).toEqual(conflictBody)
    expect(mockRouteContext.em.fork).not.toHaveBeenCalled()
  })

  it('keeps the localized duplicate-value response for uncoded command conflicts', async () => {
    mockCommandBus.execute.mockRejectedValue(new CrudHttpError(409, { error: 'An entry with this value already exists' }))
    const { PATCH } = await import('../route')
    const response = await PATCH(
      new Request('http://localhost/api/customers/dictionaries/person-company-roles/11111111-1111-4111-8111-111111111111', {
        method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ value: 'duplicate' }),
      }),
      { params: { kind: 'person-company-roles', id: '11111111-1111-4111-8111-111111111111' } },
    )
    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({ error: 'An entry with this value already exists' })
  })

  it('passes command field errors through on PATCH', async () => {
    const body = { error: 'The value of a company type cannot be changed.', fieldErrors: { value: 'The value of a company type cannot be changed.' } }
    mockCommandBus.execute.mockRejectedValue(new CrudHttpError(400, body))
    jest.mocked(mapDictionaryKind).mockReturnValueOnce({ kind: 'company_relationship_types', mappedKind: 'company_relationship_type' } as ReturnType<typeof mapDictionaryKind>)
    const { PATCH } = await import('../route')
    const response = await PATCH(
      new Request('http://localhost/api/customers/dictionaries/company_relationship_types/11111111-1111-4111-8111-111111111111', {
        method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ value: 'renamed' }),
      }),
      { params: { kind: 'company_relationship_types', id: '11111111-1111-4111-8111-111111111111' } },
    )
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual(body)
  })

  it('keeps the generic 400 for field errors raised by other dictionary kinds on PATCH', async () => {
    mockCommandBus.execute.mockRejectedValue(new CrudHttpError(400, { error: 'raw', fieldErrors: { value: 'raw' } }))
    const { PATCH } = await import('../route')
    const response = await PATCH(
      new Request('http://localhost/api/customers/dictionaries/person-company-roles/11111111-1111-4111-8111-111111111111', {
        method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ value: 'x' }),
      }),
      { params: { kind: 'person-company-roles', id: '11111111-1111-4111-8111-111111111111' } },
    )
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: 'Failed to save dictionary entry' })
  })

  it('keeps the generic 400 for command errors without field errors on PATCH', async () => {
    mockCommandBus.execute.mockRejectedValue(new CrudHttpError(400, { error: 'raw' }))
    const { PATCH } = await import('../route')
    const response = await PATCH(
      new Request('http://localhost/api/customers/dictionaries/person-company-roles/11111111-1111-4111-8111-111111111111', {
        method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ value: 'x' }),
      }),
      { params: { kind: 'person-company-roles', id: '11111111-1111-4111-8111-111111111111' } },
    )
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: 'Failed to save dictionary entry' })
  })

  it('returns a translated 409 when deleting a role type that is still in use', async () => {
    mockCommandBus.execute.mockRejectedValue(
      new CrudHttpError(409, {
        code: 'role_type_in_use',
        error: 'Role type is in use',
        usageCount: 4,
      }),
    )

    const { DELETE } = await import('../route')
    const response = await DELETE(
      new Request('http://localhost/api/customers/dictionaries/person-company-roles/11111111-1111-4111-8111-111111111111', {
        method: 'DELETE',
      }),
      { params: { kind: 'person-company-roles', id: '11111111-1111-4111-8111-111111111111' } },
    )
    const body = await response.json()

    expect(response.status).toBe(409)
    expect(body).toEqual(
      expect.objectContaining({
        code: 'role_type_in_use',
        usageCount: 4,
        error: 'This role type is assigned to 4 records. Remove or replace those assignments before deleting it.',
      }),
    )
  })

  it('returns a translated 409 when changing the value of a role type that is still in use', async () => {
    mockCommandBus.execute.mockRejectedValue(
      new CrudHttpError(409, {
        code: 'role_type_in_use',
        error: 'Role type is in use',
        usageCount: 2,
      }),
    )

    const { PATCH } = await import('../route')
    const response = await PATCH(
      new Request('http://localhost/api/customers/dictionaries/person-company-roles/11111111-1111-4111-8111-111111111111', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ value: 'new_value' }),
      }),
      { params: { kind: 'person-company-roles', id: '11111111-1111-4111-8111-111111111111' } },
    )
    const body = await response.json()

    expect(response.status).toBe(409)
    expect(body).toEqual(
      expect.objectContaining({
        code: 'role_type_in_use',
        usageCount: 2,
        error: 'This role type is assigned to 2 records. Remove or replace those assignments before changing its value.',
      }),
    )
  })

  it.each(['PATCH', 'DELETE'] as const)('rejects a deal type %s when all organizations are selected before any guard or command runs', async (method) => {
    const { mapDictionaryKind, resolveDictionaryRouteContext } = await import('../../../context')
    jest.mocked(mapDictionaryKind).mockReturnValueOnce({ kind: 'deal_types', mappedKind: 'deal_type' })
    jest.mocked(resolveDictionaryRouteContext).mockResolvedValueOnce({ ...mockRouteContext, allOrganizationsSelected: true } as never)
    const route = await import('../route')
    const id = '11111111-1111-4111-8111-111111111111'
    const request = new Request(`http://localhost/api/customers/dictionaries/deal_types/${id}`, method === 'PATCH'
      ? { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ label: 'Pilot' }) }
      : { method })

    const response = await route[method](request, { params: { kind: 'deal_types', id } })

    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ code: 'customer_dictionary_organization_required' })
    expect(mockRouteContext.container.resolve).not.toHaveBeenCalled()
    expect(mockCommandBus.execute).not.toHaveBeenCalled()
  })
})
