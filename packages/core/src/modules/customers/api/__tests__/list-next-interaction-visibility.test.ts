/** @jest-environment node */

type ListPayload = { items: unknown[] }
type CapturedCrudOptions = {
  actions?: { create?: { commandId?: string } }
  list: { buildFilters: (query: Record<string, unknown>, ctx: unknown) => Promise<Record<string, unknown>> }
  hooks: { afterList: (payload: ListPayload, ctx: unknown) => Promise<void> }
}

const mockCrudOptionsByCommandId = new Map<string, CapturedCrudOptions>()
const mockFindWithDecryption = jest.fn()
const mockResolveListSearchEntityIds = jest.fn()
const mockLoadCompanyListBatch = jest.fn()

jest.mock('@open-mercato/shared/lib/crud/factory', () => ({
  makeCrudRoute: jest.fn((options: CapturedCrudOptions) => {
    const commandId = options.actions?.create?.commandId
    if (commandId) mockCrudOptionsByCommandId.set(commandId, options)
    return { GET: jest.fn(), POST: jest.fn(), PUT: jest.fn(), DELETE: jest.fn() }
  }),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn((...args: unknown[]) => mockFindWithDecryption(...args)),
  findOneWithDecryption: jest.fn(),
}))

jest.mock('../utils', () => ({
  ...jest.requireActual('../utils'),
  resolveListSearchEntityIds: (input: unknown) => mockResolveListSearchEntityIds(input),
}))

jest.mock('../../lib/companyRelationshipTypes', () => ({
  ...jest.requireActual('../../lib/companyRelationshipTypes'),
  loadCompanyListBatch: (...args: unknown[]) => mockLoadCompanyListBatch(...args),
}))

jest.mock('@open-mercato/shared/lib/access/route', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/access/route'),
  resolveRouteRecordReadGuard: () => ({
    filterRows: async (_entityId: string, rows: unknown[]) => rows,
    projectRows: async (_entityId: string, rows: unknown[]) => rows,
  }),
}))

import '../people/route'
import '../companies/route'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_GRANTED = '22222222-2222-4222-8222-222222222222'
const ORG_DENIED = '33333333-3333-4333-8333-333333333333'
const USER_ID = '44444444-4444-4444-8444-444444444444'
const PERSON_GRANTED = '55555555-5555-4555-8555-555555555555'
const PERSON_DENIED = '66666666-6666-4666-8666-666666666666'
const COMPANY_ID = '77777777-7777-4777-8777-777777777777'
const SECOND_COMPANY_ID = '99999999-9999-4999-8999-999999999999'
const INTERACTION_ID = '88888888-8888-4888-8888-888888888888'
const NEXT_AT = new Date('2027-01-15T10:00:00.000Z')

type Grants = Record<string, string[]>

function buildContext(grants: Grants, organizationIds: string[] = [ORG_GRANTED], tenantWideFeatures: string[] = []) {
  const rbacService = {
    loadAcl: jest.fn(async (_userId: string, scope: { organizationId: string | null; tenantWide?: boolean }) => ({
      isSuperAdmin: false,
      features: scope.organizationId === null && scope.tenantWide === true ? tenantWideFeatures : [],
      organizations: null,
    })),
    userHasAllFeatures: jest.fn(async (_userId: string, required: string[], scope: { organizationId: string | null }) =>
      required.every((feature) => (grants[scope.organizationId ?? ''] ?? []).includes(feature))),
    loadOrganizationAcls: jest.fn(async (_userId: string, _tenantId: string, ids: string[]) =>
      new Map(ids.map((id) => [id, { features: grants[id] ?? [], isSuperAdmin: false }]))),
  }
  return {
    auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: organizationIds[0] ?? null },
    selectedOrganizationId: organizationIds.length === 1 ? organizationIds[0] : null,
    organizationIds: organizationIds.length ? organizationIds : null,
    container: {
      resolve: (token: string) => {
        if (token === 'rbacService') return rbacService
        if (token === 'em') return {}
        return undefined
      },
    },
  }
}

function crudOptions(commandId: string): CapturedCrudOptions {
  const options = mockCrudOptionsByCommandId.get(commandId)
  if (!options) throw new Error(`[internal] CRUD options are missing for ${commandId}`)
  return options
}

function nextInteractionValues() {
  return {
    next_interaction_at: NEXT_AT.toISOString(),
    next_interaction_name: 'Pricing call',
    next_interaction_ref_id: INTERACTION_ID,
    next_interaction_icon: 'phone',
    next_interaction_color: '#123456',
  }
}

const redactedNextInteraction = {
  next_interaction_at: null,
  next_interaction_name: null,
  next_interaction_ref_id: null,
  next_interaction_icon: null,
  next_interaction_color: null,
}

function personEntity(id: string, organizationId: string) {
  return {
    id,
    organizationId,
    displayName: 'Ada',
    nextInteractionAt: NEXT_AT,
    nextInteractionName: 'Pricing call',
    nextInteractionRefId: INTERACTION_ID,
    nextInteractionIcon: 'phone',
    nextInteractionColor: '#123456',
  }
}

describe.each([
  ['people', 'customers.people.create'],
  ['companies', 'customers.companies.create'],
] as const)('customers %s list next interaction search (#13986)', (_label, commandId) => {
  beforeEach(() => {
    mockResolveListSearchEntityIds.mockReset()
  })

  it('does not search or filter by the next interaction without customers.interactions.view', async () => {
    mockResolveListSearchEntityIds.mockResolvedValue(null)
    const ctx = buildContext({ [ORG_GRANTED]: ['customers.people.view', 'customers.companies.view'] })

    const filters = await crudOptions(commandId).list.buildFilters({ search: 'pricing', hasNextInteraction: 'true' }, ctx)

    const sources = mockResolveListSearchEntityIds.mock.calls[0][0].sources as Array<{ fields: string[] }>
    expect(sources.flatMap((source) => source.fields)).not.toContain('next_interaction_name')
    expect(filters.$or).not.toContainEqual({ next_interaction_name: expect.anything() })
    expect(filters.next_interaction_at).toBeUndefined()
  })

  it('rejects an advanced filter on a next interaction field without customers.interactions.view', async () => {
    const ctx = buildContext({ [ORG_GRANTED]: ['customers.people.view', 'customers.companies.view'] })

    await expect(crudOptions(commandId).list.buildFilters({
      'filter[v]': '2',
      'filter[root][combinator]': 'and',
      'filter[root][children][0][type]': 'rule',
      'filter[root][children][0][field]': 'next_interaction_name',
      'filter[root][children][0][op]': 'contains',
      'filter[root][children][0][value]': 'pricing',
    }, ctx)).rejects.toMatchObject({ status: 400 })
  })

  it('keeps the next interaction searchable when every organization in scope grants the feature', async () => {
    mockResolveListSearchEntityIds.mockResolvedValue(null)
    const ctx = buildContext({ [ORG_GRANTED]: ['customers.interactions.view'] })

    const filters = await crudOptions(commandId).list.buildFilters({ search: 'pricing', hasNextInteraction: 'true' }, ctx)

    const sources = mockResolveListSearchEntityIds.mock.calls[0][0].sources as Array<{ fields: string[] }>
    expect(sources.flatMap((source) => source.fields)).toContain('next_interaction_name')
    expect(filters.$or).toContainEqual({ next_interaction_name: { $ilike: '%pricing%' } })
    expect(filters.next_interaction_at).toEqual({ $exists: true })
  })

  it('requires a tenant-wide grant when the list spans every organization', async () => {
    mockResolveListSearchEntityIds.mockResolvedValue(null)
    const denied = buildContext({}, [], [])
    const granted = buildContext({}, [], ['customers.interactions.view'])

    const deniedFilters = await crudOptions(commandId).list.buildFilters({ search: 'pricing', hasNextInteraction: 'true' }, denied)
    const grantedFilters = await crudOptions(commandId).list.buildFilters({ search: 'pricing', hasNextInteraction: 'true' }, granted)

    expect(denied.container.resolve('rbacService').loadAcl).toHaveBeenCalledWith(
      USER_ID,
      expect.objectContaining({ organizationId: null, tenantWide: true }),
    )
    expect(deniedFilters.$or).not.toContainEqual({ next_interaction_name: expect.anything() })
    expect(deniedFilters.next_interaction_at).toBeUndefined()
    expect(grantedFilters.$or).toContainEqual({ next_interaction_name: { $ilike: '%pricing%' } })
    expect(grantedFilters.next_interaction_at).toEqual({ $exists: true })
  })

  it('drops the next interaction search when one organization in scope lacks the feature', async () => {
    mockResolveListSearchEntityIds.mockResolvedValue(null)
    const ctx = buildContext({ [ORG_GRANTED]: ['customers.interactions.view'] }, [ORG_GRANTED, ORG_DENIED])

    const filters = await crudOptions(commandId).list.buildFilters({ search: 'pricing' }, ctx)

    expect(filters.$or).not.toContainEqual({ next_interaction_name: expect.anything() })
  })
})

describe('customers people list next interaction and company visibility (#13986)', () => {
  beforeEach(() => {
    mockFindWithDecryption.mockReset()
    mockFindWithDecryption.mockImplementation(async (_em: unknown, entity: { name?: string }) => {
      if (entity?.name === 'CustomerEntity') {
        return [personEntity(PERSON_GRANTED, ORG_GRANTED), personEntity(PERSON_DENIED, ORG_DENIED)]
      }
      return [
        { entity: { id: PERSON_GRANTED }, company: { id: COMPANY_ID }, firstName: 'Ada' },
        { entity: { id: PERSON_DENIED }, company: { id: COMPANY_ID }, firstName: 'Grace' },
      ]
    })
  })

  it('nulls next interaction fields per organization and the company id without customers.companies.view', async () => {
    const ctx = buildContext(
      { [ORG_GRANTED]: ['customers.interactions.view'], [ORG_DENIED]: ['customers.companies.view'] },
      [ORG_GRANTED, ORG_DENIED],
    )
    const payload: ListPayload = {
      items: [
        { id: PERSON_GRANTED, organization_id: ORG_GRANTED, ...nextInteractionValues() },
        { id: PERSON_DENIED, organization_id: ORG_DENIED, ...nextInteractionValues() },
      ],
    }

    await crudOptions('customers.people.create').hooks.afterList(payload, ctx)

    const [granted, denied] = payload.items as Array<Record<string, unknown>>
    expect(granted).toMatchObject({ ...nextInteractionValues(), company_entity_id: null })
    expect(denied).toMatchObject({ ...redactedNextInteraction, company_entity_id: COMPANY_ID })
  })

  it('nulls next interaction fields on rows the hydration lookup did not return', async () => {
    mockFindWithDecryption.mockResolvedValue([])
    const ctx = buildContext({ [ORG_GRANTED]: ['customers.people.view'] })
    const payload: ListPayload = {
      items: [{ id: PERSON_GRANTED, organization_id: ORG_GRANTED, ...nextInteractionValues() }],
    }

    await crudOptions('customers.people.create').hooks.afterList(payload, ctx)

    expect(payload.items[0]).toMatchObject(redactedNextInteraction)
  })
})

describe('customers companies list next interaction visibility (#13986)', () => {
  beforeEach(() => {
    mockLoadCompanyListBatch.mockReset().mockResolvedValue([])
  })

  it('nulls next interaction fields for organizations without customers.interactions.view', async () => {
    const ctx = buildContext({ [ORG_GRANTED]: ['customers.interactions.view'] }, [ORG_GRANTED, ORG_DENIED])
    const payload: ListPayload = {
      items: [
        { id: COMPANY_ID, organization_id: ORG_GRANTED, ...nextInteractionValues() },
        { id: SECOND_COMPANY_ID, organization_id: ORG_DENIED, ...nextInteractionValues() },
      ],
    }

    await crudOptions('customers.companies.create').hooks.afterList(payload, ctx)

    const [granted, denied] = payload.items as Array<Record<string, unknown>>
    expect(granted).toMatchObject(nextInteractionValues())
    expect(denied).toMatchObject(redactedNextInteraction)
  })
})
