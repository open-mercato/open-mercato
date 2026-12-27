import './scope-fixture'
import { z } from 'zod'
import { createRecordAccessFixture } from '@open-mercato/shared/lib/access/__fixtures__/recordAccessFixture'
import type { AiApiOperationRequest } from '@open-mercato/shared/lib/ai/api-operation-runner'
import { requireInteractionUsersInScope } from '../../lib/interactionUsers'
import { CustomerEntity } from '../../data/entities'
import intakeTools from '../../ai-tools/intake-pack'
import peopleTools from '../../ai-tools/people-pack'
import companyTools from '../../ai-tools/companies-pack'
import type { CustomersToolContext } from '../../ai-tools/types'
import { knownFeatureIds, makeCtx } from './shared'

const runMock = jest.fn()
const findMock = jest.fn()
const findOneMock = jest.fn()
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/encryption/find'),
  findWithDecryption: (...args: unknown[]) => findMock(...args),
  findOneWithDecryption: (...args: unknown[]) => findOneMock(...args),
}))
const runnerMock = jest.fn((_ctx: unknown) => ({ run: runMock }))

jest.mock('@open-mercato/shared/lib/ai/api-operation-runner', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/ai/api-operation-runner'),
  createAiApiOperationRunner: (ctx: unknown) => runnerMock(ctx),
}))
jest.mock('../../lib/interactionUsers', () => ({ requireInteractionUsersInScope: jest.fn() }))

const personId = 'c8498358-f485-422e-813d-95b541d4fe12'
const companyId = '829a4596-31cc-46b2-a47f-d2499c0ebfb3'
const otherId = '5225e48d-0dcf-4763-8db3-b1b27ed13e43'
const userId = '7bf9c903-2cc0-436a-b1c6-81672a41f07f'
const version = '2026-07-12T19:11:20.123Z'
const scope = { tenantId: 'tenant-1', organizationId: 'org-1' }
const page = (items: unknown[]) => ({ items, total: items.length })
const success = (data: unknown) => ({ success: true, statusCode: 200, data })
const context = (recordId?: string): CustomersToolContext => ({
  ...makeCtx() as unknown as CustomersToolContext,
  ...(recordId ? { expectedRecordVersions: { [recordId]: version } } : {}),
})
function tool(name: string) {
  const definition = intakeTools.find((entry) => entry.name === `customers.${name}`)
  if (!definition) throw new Error(`Missing tool ${name}`)
  return definition
}

beforeEach(() => {
  runMock.mockReset()
  findOneMock.mockReset()
  findMock.mockReset().mockImplementation(async (_em, _model, where) => where.kind === 'person'
    ? [{ id: personId, primaryEmail: ' Jess@Example.org ' }]
    : [])
  runnerMock.mockClear()
  jest.mocked(requireInteractionUsersInScope).mockReset()
})

describe.each([
  ['people', peopleTools],
  ['companies', companyTools],
] as const)('selected %s review', (resource, tools) => {
  const definition = tools.find((entry) => entry.name === `customers.list_${resource}`)!

  it('narrows the scoped route with deduplicated IDs while preserving search and pagination', async () => {
    const ctx = context()
    runMock.mockResolvedValueOnce(success(page([])))
    await definition.handler({ ids: [personId.toUpperCase(), personId, otherId], q: 'west', limit: 10, offset: 10 }, ctx)
    expect(runnerMock).toHaveBeenCalledWith(expect.objectContaining({
      ...scope, tool: expect.objectContaining({ requiredFeatures: [`customers.${resource}.view`] }),
    }))
    expect(runMock).toHaveBeenCalledWith({
      method: 'GET', path: `/customers/${resource}`,
      query: { ids: `${personId},${otherId}`, search: 'west', page: 2, pageSize: 10 },
    })
  })

  it('never widens an empty, mixed-invalid or oversized selection to an unrestricted list', async () => {
    for (const ids of [[], [personId, 'not-an-id'], [personId, ''], Array(101).fill(otherId), null]) {
      expect(definition.inputSchema.safeParse({ ids }).success).toBe(false)
      await expect(definition.handler({ ids }, context())).rejects.toThrow()
    }
    expect(runMock).not.toHaveBeenCalled()
  })
})

describe('intake discovery', () => {
  it('uses CRM grants, serializable object inputs and approval previews for every write', () => {
    for (const definition of intakeTools) {
      expect(definition.requiredFeatures?.length).toBeGreaterThan(0)
      for (const feature of definition.requiredFeatures ?? []) expect(knownFeatureIds.has(feature)).toBe(true)
      expect(z.toJSONSchema(definition.inputSchema, { io: 'input' }).type).toBe('object')
      if (definition.isMutation) expect(definition.loadBeforeRecord).toBeInstanceOf(Function)
    }
    expect(z.toJSONSchema(tool('create_person').inputSchema, { io: 'input' }).required).toEqual(['firstName', 'lastName'])
    expect(z.toJSONSchema(tool('create_company').inputSchema, { io: 'input' }).required).toEqual(['displayName'])
  })

  it('keeps conflicting phone and email candidates for review, including secondary active affiliations', async () => {
    runMock.mockImplementation(async ({ path, query }: AiApiOperationRequest) => {
      if (path === '/customers/people/check-phone') return success({ match: { id: otherId, displayName: 'Jo' } })
      if (path === '/customers/people' && query?.ids) return success(page([
        { id: personId, display_name: 'Jess', primary_email: 'Jess@Example.org' },
      ]))
      if (path === '/customers/people') return success(page([
        { id: otherId, display_name: 'Jo', primary_phone: '+1 (415) 555-0123' },
        { id: userId, display_name: 'Partial', primary_phone: '+1 415 555 0123 4567' },
      ]))
      if (path === `/customers/people/${personId}/companies`) return success(page([
        { id: otherId, companyId, displayName: 'Example', isPrimary: false },
      ]))
      return success(page([]))
    })
    const result = await tool('match_lead').handler({ phone: '+1 415-555-0123', email: 'Jess@Example.org', companyId }, context())
    expect(result).toMatchObject({
      needsReview: true, truncated: false, phoneUniquenessUnverified: true,
      people: [
        { id: personId, matchedBy: ['email'], affiliations: [{ companyId, isPrimary: false }], matchesCompany: true },
        { id: otherId, matchedBy: ['phone'], matchesCompany: false },
      ],
    })
    expect(runMock).toHaveBeenCalledWith(expect.objectContaining({ path: '/customers/people/check-phone', query: { digits: '14155550123' } }))
    expect(runMock).toHaveBeenCalledWith(expect.objectContaining({ path: '/customers/people', query: expect.objectContaining({ ids: personId }) }))
    expect(runMock.mock.calls.every(([request]) => request.method === 'GET')).toBe(true)
  })

  it('never promotes a single phone hit to a proven unique match', async () => {
    runMock.mockResolvedValueOnce(success({ match: { id: personId, displayName: 'Jess' } }))
      .mockResolvedValue(success(page([])))
    expect(await tool('match_lead').handler({ phone: '+1 415-555-0123' }, context())).toMatchObject({
      needsReview: true, people: [{ id: personId, matchedBy: ['phone'] }],
    })
  })

  it.each([
    ['displayName', 'hidden', null],
    ['display_name', 'masked', 'Restricted'],
  ] as const)('projects %s from the phone and affiliation routes', async (field, level, expected) => {
    const fixture = createRecordAccessFixture({
      fieldLevels: { 'customers:customer_entity': { [field]: level } }, maskValue: 'Restricted',
    })
    const ctx = makeCtx()
    ctx.container.resolve.mockImplementation((name: string) => {
      if (name === 'accessScopeFieldHook') return fixture.fieldHook
      if (name === 'accessScopeQueryHook') return fixture.queryHook
      return undefined
    })
    runMock.mockResolvedValueOnce(success({ match: { id: personId, displayName: 'Private person' } }))
      .mockResolvedValueOnce(success(page([]))).mockResolvedValueOnce(success(page([])))
      .mockResolvedValueOnce(success(page([{ id: otherId, companyId, displayName: 'Private company', isPrimary: false }])))
    const result = await tool('match_lead').handler({ phone: '14155550123' }, ctx as unknown as CustomersToolContext)
    expect(result).toMatchObject({
      needsReview: true, people: [{
        id: personId, displayName: expected,
        affiliations: [{ linkId: otherId, companyId, displayName: expected, isPrimary: false }],
      }],
    })
    expect(JSON.stringify(result)).not.toContain('Private')
  })

  it('finds formatted company phones without text search and ignores partial digits', async () => {
    runMock.mockImplementation(async ({ path, query }: AiApiOperationRequest) => {
      if (path === '/customers/people/check-phone') return success({ match: null })
      if (path !== '/customers/companies' || !query?.hasPhone) return success(page([]))
      return success(page([
        { id: companyId, display_name: 'Example', primary_phone: '+1 (415) 555-0123' },
        { id: otherId, display_name: 'Other', primary_phone: '+1 (415) 555-0123-4' },
      ]))
    })
    expect(await tool('match_lead').handler({ phone: '14155550123' }, context())).toMatchObject({
      needsReview: true, companyPhoneLookupUnverified: false, companies: [{ id: companyId, matchedBy: ['phone'] }], people: [],
    })
    expect(runMock).toHaveBeenCalledWith({
      method: 'GET', path: '/customers/companies', query: { hasPhone: true, page: 1, pageSize: 100 },
    })
    expect(runMock).toHaveBeenCalledTimes(3)
  })

  it.each([
    { items: [], total: 101 },
    { items: [], total: 0, totalIsCapped: true },
    { items: [{ id: companyId, displayName: 'Restricted', primary_phone: null }], total: 1 },
  ])('flags an incomplete or redacted company phone page for review even with no visible matches', async (companies) => {
    runMock.mockResolvedValueOnce(success({ match: null })).mockResolvedValueOnce(success(page([])))
      .mockResolvedValueOnce(success(companies)).mockResolvedValueOnce(success(page([])))
    expect(await tool('match_lead').handler({ phone: '14155550123' }, context())).toMatchObject({
      needsReview: true, companyPhoneLookupUnverified: true, people: [], companies: [],
    })
    expect(runMock).toHaveBeenCalledTimes(4)
    expect(runMock).toHaveBeenLastCalledWith({
      method: 'GET', path: '/customers/companies', query: { search: '14155550123', page: 1, pageSize: 10 },
    })
  })

  it('keeps exact search hits beyond the bounded page and never treats a partial lookup as unique', async () => {
    runMock.mockImplementation(async ({ path, query }: AiApiOperationRequest) => {
      if (path === '/customers/people/check-phone') return success({ match: { id: personId, displayName: 'Jess' } })
      if (path === '/customers/people' && query?.ids) return success(page([
        { id: personId, primary_email: 'jess@example.org', primary_phone: '14155550123' },
      ]))
      if (path === '/customers/companies' && query?.hasPhone) return success({ items: [], total: 101 })
      if (path === '/customers/companies' && query?.search) return success(page([
        { id: companyId, displayName: 'Example', primaryPhone: '14155550123' },
      ]))
      return success(page([]))
    })
    expect(await tool('match_lead').handler({ phone: '14155550123', email: 'jess@example.org' }, context())).toMatchObject({
      needsReview: true, companyPhoneLookupUnverified: true, truncated: true,
      people: [{ id: personId, matchedBy: ['email', 'phone'] }], companies: [{ id: companyId, matchedBy: ['phone'] }],
    })
  })

  it('deduplicates converging matches and distinguishes an empty lookup from a failed lookup', async () => {
    const contact = { id: personId, display_name: 'Jess', primary_email: 'jess@example.org', primary_phone: '14155550123' }
    runMock.mockResolvedValueOnce(success(page([contact])))
      .mockResolvedValueOnce(success({ match: { id: personId, displayName: 'Jess' } }))
      .mockResolvedValueOnce(success(page([contact]))).mockResolvedValue(success(page([])))
    const definition = tool('match_lead')
    expect(await definition.handler({ email: 'jess@example.org', phone: '+1 415-555-0123' }, context())).toMatchObject({
      needsReview: false, people: [{ id: personId, matchedBy: ['email', 'phone'] }],
    })
    expect(await definition.handler({ email: 'unknown@example.org' }, context())).toMatchObject({
      needsReview: false, people: [], companies: [],
    })
    runMock.mockResolvedValueOnce({ success: false, statusCode: 403, error: 'Forbidden' })
    await expect(definition.handler({ email: 'jess@example.org' }, context())).rejects.toMatchObject({ status: 403 })
  })

  it('resolves encrypted primary addresses by organization and keeps all exact matches for review', async () => {
    findMock.mockResolvedValueOnce([
      { id: personId, primaryEmail: 'Jess@example.org' },
      { id: otherId, primaryEmail: 'jess@example.org' },
      { id: userId, primaryEmail: 'different@example.org' },
    ]).mockResolvedValueOnce([{ id: companyId, primaryEmail: 'jess@example.org' }])
    const match = (id: string) => ({ id, primary_email: 'jess@example.org' })
    runMock.mockResolvedValueOnce(success(page([match(personId), match(otherId)])))
      .mockResolvedValueOnce(success(page([match(companyId)]))).mockResolvedValue(success(page([])))
    expect(await tool('match_lead').handler({ email: 'jess@example.org' }, context())).toMatchObject({
      needsReview: true, people: [{ id: personId }, { id: otherId }], companies: [{ id: companyId }],
    })
    for (const kind of ['person', 'company']) {
      expect(findMock).toHaveBeenCalledWith(expect.anything(), expect.anything(),
        expect.objectContaining({ ...scope, kind, deletedAt: null, $or: [
          { primaryEmailHash: { $in: expect.any(Array) } }, { primaryEmailHash: null },
        ] }), expect.objectContaining({ disableIdentityMap: true }), scope)
    }
    expect(runMock).toHaveBeenCalledWith(expect.objectContaining({
      path: '/customers/people', query: expect.objectContaining({ ids: `${personId},${otherId}` }),
    }))
  })

  describe.each([['person', personId], ['company', companyId]] as const)('%s email projection', (kind, id) => {
    it.each([
      ['absent', []],
      ['hidden', [{ id, display_name: 'Private' }]],
      ['masked', [{ id, display_name: 'Private', primary_email: '••••' }]],
      ['inconsistent across aliases', [{ id, display_name: 'Private', primary_email: null, primaryEmail: 'jess@example.org' }]],
      ['changed', [{ id, display_name: 'Private', primaryEmail: 'changed@example.org' }]],
    ] as const)('requires review without disclosing the candidate when its address is %s', async (_state, items) => {
      const email = 'jess@example.org'
      findMock.mockImplementation(async (_em, _model, where) => where.kind === kind ? [{ id, primaryEmail: email }] : [])
      runMock.mockResolvedValueOnce(success({ items, total: items.length }))
      const result = await tool('match_lead').handler({ email }, context())
      expect(result).toMatchObject({ needsReview: true, people: [], companies: [], truncated: false })
      expect(JSON.stringify(result)).not.toContain(id)
      expect(JSON.stringify(result)).not.toContain('Private')
      expect(runMock).toHaveBeenCalledTimes(1)
    })
  })

  it('requires review when one exact duplicate is missing from an otherwise conclusive page', async () => {
    const email = 'jess@example.org'
    findMock.mockResolvedValueOnce([{ id: personId, primaryEmail: email }, { id: otherId, primaryEmail: email }])
      .mockResolvedValueOnce([])
    runMock.mockResolvedValueOnce(success(page([{ id: personId, primaryEmail: email }])))
      .mockResolvedValueOnce(success(page([])))
    const result = await tool('match_lead').handler({ email }, context())
    expect(result).toMatchObject({ needsReview: true, people: [{ id: personId }], truncated: false })
    expect(JSON.stringify(result)).not.toContain(otherId)
  })

  it('refuses to infer absence from an unselected organization or an unreadable address', async () => {
    const definition = tool('match_lead')
    const email = 'jess@example.org'
    await expect(definition.handler({ email }, { ...context(), organizationId: null })).rejects.toThrow('organization')
    expect(findMock).not.toHaveBeenCalled()
    findMock.mockResolvedValueOnce([{ id: personId, primaryEmail: 'AAAAAAAAAAAAAAAA:YWJjZA==:AAAAAAAAAAAAAAAAAAAAAA==:v1' }])
    await expect(definition.handler({ email }, context())).rejects.toThrow('unreadable')
    expect(runMock).not.toHaveBeenCalled()
  })

  it('treats a truncated identifier preview as uncertain and requires both company route features', async () => {
    const definition = tool('match_company_identifier')
    const body = { category: 'tax', type: 'eu_vat', country: 'DE', value: 'DE123456789' }
    runMock.mockResolvedValueOnce(success({ matches: [{ companyEntityId: companyId, displayName: 'Example' }], truncated: true }))
    expect(definition.requiredFeatures).toEqual(['customers.companies.view', 'customers.companies.manage'])
    expect(definition.isMutation).toBe(false)
    expect(await definition.handler(body, context())).toMatchObject({ needsReview: true, truncated: true })
    expect(runMock).toHaveBeenCalledWith({ method: 'POST', path: '/customers/company-identifiers/duplicates', body })
  })

  it('lists assignable user IDs without exposing staff record internals', async () => {
    runMock.mockResolvedValueOnce(success(page([{ userId, displayName: 'Jess', id: otherId, user: { id: userId } }])))
    const definition = tool('list_assignable_owners')
    expect(definition.requiredFeatures).toEqual(['customers.interactions.manage'])
    const result = await definition.handler({ search: 'Jess' }, { ...context(), userFeatures: ['customers.interactions.manage'] })
    expect(result).toEqual({ items: [{ userId, displayName: 'Jess' }], total: 1, page: 1, pageSize: 20 })
    expect(runMock).toHaveBeenCalledWith({ method: 'GET', path: '/staff/team-members/assignable', query: { page: 1, pageSize: 20, search: 'Jess' } })
  })
})

describe('contact and account intake', () => {
  it.each([
    ['create_person', { firstName: 'Jess', lastName: 'Ward', companyEntityId: companyId }, 'people'],
    ['create_company', { displayName: 'Example', domain: 'example.org', parentCompanyId: companyId }, 'companies'],
  ] as const)('previews %s without writing and returns the entity id after approval', async (name, values, resource) => {
    const input = { ...values, source: 'referral', ownerUserId: userId, customFields: { segment: 'Retail' } }
    const definition = tool(name)
    expect(await definition.loadBeforeRecord!(input, context())).toMatchObject({
      recordVersion: null, before: {}, after: { ...input, organizationId: scope.organizationId },
    })
    expect(requireInteractionUsersInScope).toHaveBeenCalledWith(expect.anything(), scope, { ownerUserId: userId })
    expect(runMock).not.toHaveBeenCalled()
    runMock.mockResolvedValueOnce(success({ id: otherId, personId, companyId }))
    expect(await definition.handler(input, context())).toMatchObject({ recordId: otherId, commandName: `customers.${resource}.create` })
    expect(runMock).toHaveBeenCalledWith({ method: 'POST', path: `/customers/${resource}`, body: input })
  })

  it.each([
    ['update_person', 'person', 'people', personId, 'jobTitle'],
    ['update_company', 'company', 'companies', companyId, 'legalName'],
  ] as const)('limits %s diffs to proposed changes and forwards only the approved version', async (name, kind, resource, id, key) => {
    const definition = tool(name)
    const input = { id, [key]: 'New', source: 'import', customFields: { segment: 'Retail' } }
    runMock.mockResolvedValueOnce(success({
      [kind]: { id, ...scope, source: 'form', updatedAt: version },
      profile: { id: otherId, [key]: 'Old' }, customFields: { segment: 'Travel', private: 'omit' },
    }))
    expect(await definition.loadBeforeRecord!(input, context())).toEqual({
      entityType: `customers.${kind}`, recordId: id, recordVersion: version,
      before: { [key]: 'Old', source: 'form', customFields: { segment: 'Travel' } },
      after: { [key]: 'New', source: 'import', customFields: { segment: 'Retail' } },
    })
    expect(runnerMock).toHaveBeenCalledWith(expect.objectContaining({ tool: definition }))
    runMock.mockResolvedValueOnce(success({ ok: true }))
    await definition.handler(input, context(id))
    expect(runMock).toHaveBeenLastCalledWith({ method: 'PUT', path: `/customers/${resource}`, body: input, expectedUpdatedAt: version })
  })

  it('rejects invalid input, unauthorized owners, and entities outside active scope before a write', async () => {
    const definition = tool('update_person')
    for (const invalid of [{ id: personId }, { id: personId, tenantId: otherId }, { id: personId, organizationId: otherId }, { id: personId, customFields: {} }]) {
      expect(definition.inputSchema.safeParse(invalid).success).toBe(false)
    }
    jest.mocked(requireInteractionUsersInScope).mockRejectedValueOnce(new Error('Owner unavailable'))
    await expect(definition.handler({ id: personId, ownerUserId: userId }, context())).rejects.toThrow('Owner unavailable')
    await expect(definition.handler({ id: personId, source: 'form' }, { ...context(), organizationId: null })).rejects.toThrow()
    expect(runMock).not.toHaveBeenCalled()
    runMock.mockResolvedValueOnce(success({ person: { id: personId, ...scope, organizationId: otherId, updatedAt: version } }))
    await expect(definition.loadBeforeRecord!({ id: personId, source: 'form' }, context())).rejects.toThrow('unavailable')
  })
})

describe('customer role types', () => {
  const target = { entityType: 'person', entityId: personId }
  const assign = { ...target, action: 'assign', roleType: 'account_manager', userId }
  const list = tool('list_entity_roles')
  const manage = tool('manage_entity_role')
  const dictionary = '/customers/dictionaries/person-company-roles'
  const entries = [
    { value: 'buyer', label: 'Buyer', organizationId: scope.organizationId, usageCount: 6 },
    { value: 'account_manager', label: 'Account manager', organizationId: 'parent', isInherited: true },
    { value: 'sibling_only', label: 'Sibling only', organizationId: 'sibling', isInherited: true },
    { value: 'x'.repeat(101), label: 'Too long to assign', organizationId: scope.organizationId },
  ]
  const resolveAncestorIds = jest.fn()
  function roleContext(userFeatures = ['customers.roles.view', 'customers.roles.manage']) {
    const ctx = makeCtx({ userFeatures, allowedOrganizationIds: [scope.organizationId, 'sibling'] })
    ctx.container.resolve.mockImplementation((name: string) => {
      if (name === 'organizationHierarchyService') return { resolveAncestorIds }
      if (name === 'em') return ctx.em
      return undefined
    })
    return ctx as unknown as CustomersToolContext
  }
  beforeEach(() => {
    resolveAncestorIds.mockReset().mockResolvedValue(['parent'])
    findOneMock.mockResolvedValue({ ...scope, id: personId, kind: 'person', updatedAt: version })
    runMock.mockImplementation(async ({ path }: AiApiOperationRequest) => success(page(path === dictionary ? entries : [])))
  })

  it('keeps the existing assignment-only read and makes discovery opt-in', async () => {
    await expect(list.handler(target, roleContext(['customers.roles.view']))).resolves.toEqual({ ...target, items: [] })
    expect(runMock).toHaveBeenCalledTimes(1)
    expect(runMock).toHaveBeenCalledWith({ method: 'GET', path: `/customers/people/${personId}/roles` })
    expect(list.inputSchema.safeParse({ ...target, includeRoleTypes: true, organizationId: 'sibling' }).success).toBe(false)
  })

  it('returns only assignable local and inherited values and labels for a role viewer', async () => {
    await expect(list.handler({ ...target, includeRoleTypes: true }, roleContext(['customers.roles.view']))).resolves.toEqual({
      ...target, items: [], roleTypes: [{ value: 'buyer', label: 'Buyer' }, { value: 'account_manager', label: 'Account manager' }],
    })
    expect(findOneMock).toHaveBeenCalledWith(expect.anything(), CustomerEntity,
      { ...scope, id: personId, kind: 'person', deletedAt: null }, expect.anything(), expect.objectContaining(scope))
    expect(resolveAncestorIds).toHaveBeenCalledWith(scope)
    expect(runMock).toHaveBeenCalledWith({ method: 'GET', path: dictionary, query: { organizationId: scope.organizationId } })
    expect(runMock).toHaveBeenCalledTimes(2)
  })

  it('allows the exact inherited token and rejects labels, unconfigured tokens and visible sibling values before approval', async () => {
    await expect(manage.loadBeforeRecord!(assign, roleContext())).resolves.toMatchObject({
      recordId: 'new', after: { entityId: personId, roleType: 'account_manager', userId },
    })
    for (const roleType of ['Account manager', 'ACCOUNT_MANAGER', 'consultant', 'sibling_only']) {
      await expect(manage.loadBeforeRecord!({ ...assign, roleType }, roleContext())).rejects.toMatchObject({ status: 400 })
    }
    expect(runMock.mock.calls.every(([request]) => request.path === dictionary && request.method === 'GET')).toBe(true)
  })

  it('refuses discovery or assignment preview without the relevant roles grant or a scoped target', async () => {
    const query = { ...target, includeRoleTypes: true }
    await expect(list.handler(query, roleContext(['customers.people.view']))).rejects.toMatchObject({ status: 403 })
    await expect(manage.loadBeforeRecord!(assign, roleContext(['customers.roles.view']))).rejects.toMatchObject({ status: 403 })
    await expect(list.handler(query, { ...roleContext(), organizationId: null })).rejects.toMatchObject({ status: 403 })
    findOneMock.mockResolvedValue({ ...scope, id: personId, kind: 'person', organizationId: 'sibling' })
    await expect(list.handler(query, roleContext())).rejects.toMatchObject({ status: 404 })
    await expect(manage.loadBeforeRecord!(assign, roleContext())).rejects.toMatchObject({ status: 404 })
    expect(runMock).not.toHaveBeenCalled()
  })
})

describe('customer links and assignments', () => {
  it.each([
    ['manage_address', { action: 'create', entityId: companyId, fields: { addressLine1: '8 North Road', city: 'Paris' } },
      { method: 'POST', path: '/customers/addresses', body: { entityId: companyId, addressLine1: '8 North Road', city: 'Paris' } }],
    ['manage_tag', { action: 'unassign', entityId: companyId, tagId: otherId },
      { method: 'POST', path: '/customers/tags/unassign', body: { entityId: companyId, tagId: otherId } }],
    ['manage_entity_role', { action: 'assign', entityType: 'person', entityId: personId, roleType: 'consultant', userId },
      { method: 'POST', path: `/customers/people/${personId}/roles`, body: { roleType: 'consultant', userId } }],
    ['manage_entity_role', { action: 'remove', entityType: 'person', entityId: personId, roleId: otherId },
      { method: 'DELETE', path: `/customers/people/${personId}/roles`, query: { roleId: otherId, expectedRoleUpdatedAt: version } }],
    ['manage_person_company_link', { action: 'make_primary', personId, companyId },
      { method: 'PATCH', path: `/customers/people/${personId}/companies/${companyId}`, body: { isPrimary: true }, expectedUpdatedAt: version }],
    ['manage_person_company_link', { action: 'unlink', personId, companyId },
      { method: 'DELETE', path: `/customers/people/${personId}/companies/${companyId}`, expectedUpdatedAt: version }],
  ] as const)('dispatches only the approved %s operation', async (name, input, operation) => {
    const definition = tool(name)
    if (['remove', 'unassign', 'unlink'].includes(input.action)) {
      expect(typeof definition.isDestructive === 'function' && definition.isDestructive(input)).toBe(true)
    }
    runMock.mockResolvedValueOnce(success({ ok: true, id: otherId }))
    await definition.handler(input, context(name === 'manage_entity_role' ? otherId : personId))
    expect(runMock).toHaveBeenCalledTimes(1)
    expect(runMock).toHaveBeenCalledWith(operation)
  })

  it.each([
    ['manage_address', { action: 'create', entityId: companyId, fields: { city: 'Paris' } }],
    ['manage_address', { action: 'update', entityId: companyId, addressId: otherId, fields: { entityId: personId } }],
    ['manage_address', { action: 'update', entityId: companyId, fields: { city: 'Paris' } }],
    ['manage_tag', { action: 'assign', entityId: companyId, tagId: 'invalid' }],
    ['manage_entity_role', { action: 'reassign', entityId: companyId, entityType: 'company', userId }],
    ['manage_person_company_link', { action: 'end', personId, companyId }],
    ['manage_person_company_link', { action: 'link', personId, companyId, endedOn: '2025-01-01' }],
  ] as const)('rejects invalid %s changes before dispatch', async (name, input) => {
    await expect(tool(name).handler(input, context())).rejects.toThrow()
    expect(runMock).not.toHaveBeenCalled()
  })
  it('links secondary companies without replacing the primary affiliation', async () => {
    const input = { action: 'link', personId, companyId, isPrimary: false }
    const definition = tool('manage_person_company_link')
    runMock.mockResolvedValueOnce(success({
      person: { id: personId, ...scope, displayName: 'Jess', updatedAt: version },
      companies: [{ id: otherId, displayName: 'Primary', isPrimary: true }],
    })).mockResolvedValueOnce(success({ company: { id: companyId, ...scope, displayName: 'New' } }))
    expect(await definition.loadBeforeRecord!(input, context())).toMatchObject({
      before: { linked: false }, after: { linked: true, companyId, isPrimary: false }, recordVersion: version,
    })
    runMock.mockResolvedValueOnce(success({ ok: true, result: { id: otherId, isPrimary: false } }))
    await definition.handler(input, context(personId))
    expect(runMock).toHaveBeenLastCalledWith({
      method: 'POST', path: `/customers/people/${personId}/companies`, body: { companyId, isPrimary: false }, expectedUpdatedAt: version,
    })
  })

  it('uses the affiliation version and company entity id when ending employment', async () => {
    const input = { action: 'end', personId, companyId, endedOn: '2025-03-07', timezone: 'UTC' }
    const definition = tool('manage_person_company_link')
    runMock.mockResolvedValueOnce(success({
      person: { id: personId, ...scope, displayName: 'Jess', updatedAt: '2025-03-01T10:00:00.000Z' },
      companies: [{ id: companyId, displayName: 'Example', isPrimary: false }],
    })).mockResolvedValueOnce(success(page([{ id: personId, linkId: otherId, updatedAt: version }])))
    expect(await definition.loadBeforeRecord!(input, context())).toMatchObject({ recordId: personId, recordVersion: version })
    runMock.mockResolvedValueOnce(success({ ok: true }))
    await definition.handler(input, context(personId))
    expect(runMock).toHaveBeenLastCalledWith({
      method: 'POST', path: `/customers/people/${personId}/companies/${companyId}/end`,
      body: { endedOn: '2025-03-07', timezone: 'UTC' }, expectedUpdatedAt: version,
    })
  })

  it('uses individual tag assignment routes and preserves other tags', async () => {
    const input = { entityId: companyId, tagId: otherId, action: 'assign' }
    const definition = tool('manage_tag')
    runMock.mockResolvedValueOnce(success(page([{ id: otherId, label: 'New' }])))
    expect(await definition.loadBeforeRecord!(input, context())).toMatchObject({ after: { ...input, label: 'New' } })
    runMock.mockResolvedValueOnce(success({ id: personId }))
    await definition.handler(input, context())
    expect(runMock).toHaveBeenLastCalledWith({ method: 'POST', path: '/customers/tags/assign', body: { entityId: companyId, tagId: otherId } })
  })

  it('checks address ownership, maps snake case and sends the child version without reparenting', async () => {
    const definition = tool('manage_address')
    const input = { action: 'update', entityId: companyId, addressId: otherId, fields: { postalCode: '12345' } }
    const address = { id: otherId, entity_id: companyId, postal_code: '54321', updated_at: version }
    runMock.mockResolvedValueOnce(success(page([{ ...address, entity_id: personId }]))).mockResolvedValueOnce(success(page([address])))
    await expect(definition.loadBeforeRecord!(input, context())).rejects.toThrow('unavailable')
    expect(await definition.loadBeforeRecord!(input, context())).toMatchObject({ recordId: otherId, recordVersion: version, before: { postalCode: '54321' } })
    runMock.mockResolvedValueOnce(success({ ok: true }))
    await definition.handler(input, context(otherId))
    expect(runMock).toHaveBeenLastCalledWith({ method: 'PUT', path: '/customers/addresses', body: { id: otherId, postalCode: '12345' }, expectedUpdatedAt: version })
  })

  it('sends the reviewed assignment version separately from the parent and stops on a stale removal', async () => {
    const definition = tool('manage_entity_role')
    const input = { entityType: 'company', entityId: companyId, roleId: otherId, action: 'remove' }
    await expect(definition.handler(input, { ...context(), approvedPendingActionId: 'approved' })).rejects.toMatchObject({ status: 409 })
    expect(runMock).not.toHaveBeenCalled()
    runMock.mockResolvedValueOnce(success(page([{
      entityType: 'company', entityId: companyId, id: otherId, roleType: 'adviser', userId, updatedAt: version,
    }])))
    expect(await definition.loadBeforeRecord!(input, context())).toMatchObject({
      recordId: otherId, recordVersion: version, before: { roleType: 'adviser', userId }, after: {},
    })
    runMock.mockResolvedValueOnce({ success: false, error: 'Conflict', statusCode: 409 })
    await expect(definition.handler(input, { ...context(otherId), approvedPendingActionId: 'approved' })).rejects.toMatchObject({ status: 409 })
    expect(runMock).toHaveBeenCalledTimes(2)
    expect(runMock).toHaveBeenLastCalledWith({
      method: 'DELETE', path: `/customers/companies/${companyId}/roles`, query: { roleId: otherId, expectedRoleUpdatedAt: version },
    })
  })

  it('reassigns the selected role only and reports conflicts instead of retrying', async () => {
    const definition = tool('manage_entity_role')
    const input = { entityType: 'company', entityId: companyId, roleId: otherId, userId, action: 'reassign' }
    runMock.mockResolvedValueOnce(success(page([{
      entityType: 'company', entityId: companyId, id: otherId, roleType: 'adviser', userId: personId, updatedAt: version,
    }])))
    expect(await definition.loadBeforeRecord!(input, context())).toMatchObject({ recordVersion: version, before: { userId: personId }, after: { userId } })
    runMock.mockResolvedValueOnce({ success: false, error: 'Conflict', statusCode: 409 })
    await expect(definition.handler(input, context(otherId))).rejects.toMatchObject({ status: 409 })
    expect(runMock).toHaveBeenCalledTimes(2)
    expect(runMock).toHaveBeenLastCalledWith({
      method: 'PUT', path: `/customers/companies/${companyId}/roles`, query: { roleId: otherId }, body: { userId }, expectedUpdatedAt: version,
    })
  })
})
