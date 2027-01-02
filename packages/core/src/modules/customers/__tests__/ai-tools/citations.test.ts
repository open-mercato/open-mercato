/**
 * Citation candidate registration for the customers read tools
 * (spec 2026-12-03-ai-answer-sources-from-record-reads, Phase 2).
 */
const findWithDecryptionMock = jest.fn()
const findOneWithDecryptionMock = jest.fn()
const runMock = jest.fn()
const createRunnerMock = jest.fn((..._args: unknown[]) => ({ run: runMock }))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => findWithDecryptionMock(...args),
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryptionMock(...args),
}))

jest.mock('@open-mercato/shared/lib/ai/api-operation-runner', () => {
  const actual = jest.requireActual('@open-mercato/shared/lib/ai/api-operation-runner')
  return {
    ...actual,
    createAiApiOperationRunner: (...args: unknown[]) => createRunnerMock(...args),
  }
})

import './scope-fixture'
import peopleAiTools from '../../ai-tools/people-pack'
import companiesAiTools from '../../ai-tools/companies-pack'
import dealsAiTools from '../../ai-tools/deals-pack'
import type { CustomersToolContext } from '../../ai-tools/types'
import dealAnalyzerAiTools from '../../ai-tools/deal-analyzer-pack'
import customersAiTools from '../../ai-tools'
import { CustomerCompanyProfile, CustomerPersonProfile } from '../../data/entities'
import { makeCtx } from './shared'

const PERSON_ID = '11111111-1111-4111-8111-111111111111'
const PERSON_PROFILE_ID = '22222222-2222-4222-8222-222222222222'
const COMPANY_ID = '33333333-3333-4333-8333-333333333333'
const COMPANY_PROFILE_ID = '44444444-4444-4444-8444-444444444444'
const DEAL_ID = '55555555-5555-4555-8555-555555555555'
const OTHER_PERSON_ID = '66666666-6666-4666-8666-666666666666'

const CITING_TOOLS = [
  'customers.get_person',
  'customers.get_company',
  'customers.get_deal',
  'customers.list_people',
  'customers.list_companies',
  'customers.list_deals',
  'customers.analyze_deals',
]

const ALL_TOOLS = [...peopleAiTools, ...companiesAiTools, ...dealsAiTools, ...dealAnalyzerAiTools]

function findTool(name: string) {
  const tool = ALL_TOOLS.find((entry) => entry.name === name)
  if (!tool) throw new Error(`tool ${name} missing`)
  return tool
}

function makeCitingCtx(overrides: Record<string, unknown> = {}) {
  const citationCandidates = { register: jest.fn(), declare: jest.fn() }
  return { ...makeCtx(), citationCandidates, ...overrides }
}

function registered(ctx: { citationCandidates: { register: jest.Mock } }) {
  return ctx.citationCandidates.register.mock.calls.flatMap((call) => call[0])
}

function profile(id: string, entityId: string, organizationId = 'org-1') {
  return { id, entity: { id: entityId }, tenantId: 'tenant-1', organizationId }
}

beforeEach(() => {
  findWithDecryptionMock.mockReset()
  findOneWithDecryptionMock.mockReset()
  runMock.mockReset()
  createRunnerMock.mockClear()
})

describe('customers citation tags', () => {
  it('tags exactly the candidate read tools with "citations"', () => {
    const tagged = customersAiTools.filter((tool) => tool.tags?.includes('citations')).map((tool) => tool.name)
    expect(tagged.sort()).toEqual([...CITING_TOOLS].sort())
    for (const name of CITING_TOOLS) {
      expect(findTool(name).isMutation).toBeFalsy()
    }
  })
})

describe('customers.get_person citations', () => {
  const tool = findTool('customers.get_person')

  it('registers the person profile ref with the customer id alias, label and people-v2 href', async () => {
    runMock.mockResolvedValue({
      success: true,
      statusCode: 200,
      data: {
        person: { id: PERSON_ID, displayName: 'Jan Kowalski' },
        profile: { id: PERSON_PROFILE_ID, firstName: 'Jan', lastName: 'Kowalski' },
      },
    })
    const ctx = makeCitingCtx()
    await tool.handler({ personId: PERSON_ID }, ctx as any)
    expect(registered(ctx)).toEqual([
      {
        kind: 'record',
        ref: `customers:customer_person_profile:${PERSON_PROFILE_ID}`,
        label: 'Jan Kowalski',
        href: `/backend/customers/people-v2/${PERSON_ID}`,
        aliases: [PERSON_ID],
      },
    ])
  })

  it('falls back to the profile name when the person has no display name', async () => {
    runMock.mockResolvedValue({
      success: true,
      statusCode: 200,
      data: {
        person: { id: PERSON_ID, displayName: null },
        profile: { id: PERSON_PROFILE_ID, firstName: 'Jan', lastName: 'Kowalski' },
      },
    })
    const ctx = makeCitingCtx()
    await tool.handler({ personId: PERSON_ID }, ctx as any)
    expect(registered(ctx)[0].label).toBe('Jan Kowalski')
  })

  it('registers nothing when the person is not found', async () => {
    runMock.mockResolvedValue({ success: false, statusCode: 404, error: 'not found' })
    const ctx = makeCitingCtx()
    await tool.handler({ personId: PERSON_ID }, ctx as any)
    expect(ctx.citationCandidates.register).not.toHaveBeenCalled()
  })

  it('does not register the related sub-records', async () => {
    runMock.mockResolvedValue({
      success: true,
      statusCode: 200,
      data: {
        person: { id: PERSON_ID, displayName: 'Jan Kowalski' },
        profile: { id: PERSON_PROFILE_ID },
        deals: [{ id: DEAL_ID, title: 'Big deal' }],
        activities: [{ id: 'activity-1', subject: 'Call' }],
      },
    })
    const ctx = makeCitingCtx()
    await tool.handler({ personId: PERSON_ID, includeRelated: true }, ctx as any)
    expect(registered(ctx).map((candidate) => candidate.ref)).toEqual([
      `customers:customer_person_profile:${PERSON_PROFILE_ID}`,
    ])
  })
})

describe('customers.get_company citations', () => {
  const tool = findTool('customers.get_company')

  it('registers the company profile ref with the customer id alias, label and companies-v2 href', async () => {
    runMock.mockResolvedValue({
      success: true,
      statusCode: 200,
      data: {
        company: { id: COMPANY_ID, displayName: null },
        profile: { id: COMPANY_PROFILE_ID, brandName: 'Acme', legalName: 'Acme Sp. z o.o.' },
      },
    })
    const ctx = makeCitingCtx()
    await tool.handler({ companyId: COMPANY_ID }, ctx as any)
    expect(registered(ctx)).toEqual([
      {
        kind: 'record',
        ref: `customers:customer_company_profile:${COMPANY_PROFILE_ID}`,
        label: 'Acme',
        href: `/backend/customers/companies-v2/${COMPANY_ID}`,
        aliases: [COMPANY_ID],
      },
    ])
  })
})

describe('customers.list_people citations', () => {
  const tool = findTool('customers.list_people')

  it('looks up the page profiles in one scoped batch and registers each person', async () => {
    runMock.mockResolvedValue({
      success: true,
      statusCode: 200,
      data: {
        items: [
          { id: PERSON_ID, display_name: 'Jan Kowalski' },
          { id: OTHER_PERSON_ID, display_name: 'Out of scope' },
        ],
        total: 2,
      },
    })
    findWithDecryptionMock.mockResolvedValue([
      profile(PERSON_PROFILE_ID, PERSON_ID),
      profile('77777777-7777-4777-8777-777777777777', OTHER_PERSON_ID, 'org-other'),
    ])
    const ctx = makeCitingCtx()
    await tool.handler({}, ctx as any)

    expect(findWithDecryptionMock).toHaveBeenCalledTimes(1)
    const [, entity, where, , scope] = findWithDecryptionMock.mock.calls[0]
    expect(entity).toBe(CustomerPersonProfile)
    expect(where).toEqual({
      tenantId: 'tenant-1',
      organizationId: { $in: ['org-1'] },
      entity: { $in: [PERSON_ID, OTHER_PERSON_ID] },
    })
    expect(scope).toMatchObject({ tenantId: 'tenant-1', organizationId: 'org-1' })
    expect(registered(ctx)).toEqual([
      {
        kind: 'record',
        ref: `customers:customer_person_profile:${PERSON_PROFILE_ID}`,
        label: 'Jan Kowalski',
        href: `/backend/customers/people-v2/${PERSON_ID}`,
        aliases: [PERSON_ID],
      },
    ])
  })

  it('skips the profile lookup when no citation collector is present', async () => {
    runMock.mockResolvedValue({
      success: true,
      statusCode: 200,
      data: { items: [{ id: PERSON_ID, display_name: 'Jan Kowalski' }], total: 1 },
    })
    const ctx = makeCtx()
    const result = (await tool.handler({}, ctx as any)) as { items: unknown[] }
    expect(result.items).toHaveLength(1)
    expect(findWithDecryptionMock).not.toHaveBeenCalled()
  })

  it('registers nothing for an empty page', async () => {
    runMock.mockResolvedValue({ success: true, statusCode: 200, data: { items: [], total: 0 } })
    const ctx = makeCitingCtx()
    await tool.handler({}, ctx as any)
    expect(findWithDecryptionMock).not.toHaveBeenCalled()
    expect(ctx.citationCandidates.register).not.toHaveBeenCalled()
  })
})

describe('customers.list_companies citations', () => {
  const tool = findTool('customers.list_companies')

  it('looks up company profiles in one scoped batch and registers each company', async () => {
    runMock.mockResolvedValue({
      success: true,
      statusCode: 200,
      data: { items: [{ id: COMPANY_ID, display_name: 'Acme' }], total: 1 },
    })
    findWithDecryptionMock.mockResolvedValue([profile(COMPANY_PROFILE_ID, COMPANY_ID)])
    const ctx = makeCitingCtx()
    await tool.handler({}, ctx as any)

    expect(findWithDecryptionMock).toHaveBeenCalledTimes(1)
    expect(findWithDecryptionMock.mock.calls[0][1]).toBe(CustomerCompanyProfile)
    expect(findWithDecryptionMock.mock.calls[0][2]).toMatchObject({
      tenantId: 'tenant-1',
      organizationId: { $in: ['org-1'] },
      entity: { $in: [COMPANY_ID] },
    })
    expect(registered(ctx)).toEqual([
      {
        kind: 'record',
        ref: `customers:customer_company_profile:${COMPANY_PROFILE_ID}`,
        label: 'Acme',
        href: `/backend/customers/companies-v2/${COMPANY_ID}`,
        aliases: [COMPANY_ID],
      },
    ])
  })
})

describe('customers.list_deals citations', () => {
  const tool = findTool('customers.list_deals')

  it('cites only the returned window when it spans two pages', async () => {
    const otherDealId = '66666666-6666-4666-8666-666666666666'
    runMock
      .mockResolvedValueOnce({ success: true, data: { items: [{ id: 'skipped' }, { id: DEAL_ID }], total: 4 } })
      .mockResolvedValueOnce({ success: true, data: { items: [{ id: otherDealId }, { id: 'after' }], total: 4 } })
    const ctx = makeCitingCtx()
    await tool.handler({ limit: 2, offset: 1 }, ctx as unknown as CustomersToolContext)
    expect(registered(ctx).map((candidate) => candidate.ref)).toEqual([
      `customers:customer_deal:${DEAL_ID}`,
      `customers:customer_deal:${otherDealId}`,
    ])
  })

  it('registers every returned deal with its title and deal href', async () => {
    runMock.mockResolvedValue({
      success: true,
      statusCode: 200,
      data: { items: [{ id: DEAL_ID, title: ' Big deal ' }, { title: 'No id' }], total: 2 },
    })
    const ctx = makeCitingCtx()
    await tool.handler({}, ctx as any)
    expect(registered(ctx)).toEqual([
      {
        kind: 'record',
        ref: `customers:customer_deal:${DEAL_ID}`,
        label: 'Big deal',
        href: `/backend/customers/deals/${DEAL_ID}`,
      },
    ])
  })
})

describe('customers.get_deal citations', () => {
  const tool = findTool('customers.get_deal')

  function mockDealDetail() {
    runMock.mockImplementation(async (operation: { path: string }) => {
      if (operation.path === `/customers/deals/${DEAL_ID}`) {
        return {
          success: true,
          statusCode: 200,
          data: {
            deal: { id: DEAL_ID, title: 'Big deal' },
            people: [{ id: PERSON_ID, label: 'Jan Kowalski' }],
            companies: [{ id: COMPANY_ID, label: 'Acme' }],
          },
        }
      }
      return { success: true, statusCode: 200, data: { items: [] } }
    })
  }

  it('registers the deal only when related records are not requested', async () => {
    mockDealDetail()
    const ctx = makeCitingCtx()
    await tool.handler({ dealId: DEAL_ID }, ctx as any)
    expect(findWithDecryptionMock).not.toHaveBeenCalled()
    expect(registered(ctx)).toEqual([
      {
        kind: 'record',
        ref: `customers:customer_deal:${DEAL_ID}`,
        label: 'Big deal',
        href: `/backend/customers/deals/${DEAL_ID}`,
      },
    ])
  })

  it('registers the nested people and companies by their profile ids', async () => {
    mockDealDetail()
    findWithDecryptionMock.mockImplementation(async (_em: unknown, entity: unknown) => {
      if (entity === CustomerPersonProfile) return [profile(PERSON_PROFILE_ID, PERSON_ID)]
      if (entity === CustomerCompanyProfile) return [profile(COMPANY_PROFILE_ID, COMPANY_ID)]
      return []
    })
    const ctx = makeCitingCtx()
    await tool.handler({ dealId: DEAL_ID, includeRelated: true }, ctx as any)
    expect(registered(ctx)).toEqual([
      {
        kind: 'record',
        ref: `customers:customer_deal:${DEAL_ID}`,
        label: 'Big deal',
        href: `/backend/customers/deals/${DEAL_ID}`,
      },
      {
        kind: 'record',
        ref: `customers:customer_person_profile:${PERSON_PROFILE_ID}`,
        label: 'Jan Kowalski',
        href: `/backend/customers/people-v2/${PERSON_ID}`,
        aliases: [PERSON_ID],
      },
      {
        kind: 'record',
        ref: `customers:customer_company_profile:${COMPANY_PROFILE_ID}`,
        label: 'Acme',
        href: `/backend/customers/companies-v2/${COMPANY_ID}`,
        aliases: [COMPANY_ID],
      },
    ])
    for (const call of findWithDecryptionMock.mock.calls) {
      expect(call[2]).toMatchObject({ tenantId: 'tenant-1', organizationId: { $in: ['org-1'] } })
    }
  })

  it('registers nothing when the deal is outside scope', async () => {
    runMock.mockResolvedValue({ success: false, statusCode: 403, error: 'forbidden' })
    const ctx = makeCitingCtx()
    await tool.handler({ dealId: DEAL_ID }, ctx as any)
    expect(ctx.citationCandidates.register).not.toHaveBeenCalled()
  })
})

describe('customers.analyze_deals citations', () => {
  const tool = findTool('customers.analyze_deals')

  it('registers the ranked deals it returns', async () => {
    runMock.mockResolvedValue({
      success: true,
      data: { items: [
        { id: DEAL_ID, title: 'Big deal', status: 'open', tenant_id: 'tenant-1', organization_id: 'org-1', last_contacted_at: null },
      ] },
    })
    const ctx = makeCitingCtx()
    await tool.handler({}, ctx as any)
    expect(registered(ctx)).toEqual([
      {
        kind: 'record',
        ref: `customers:customer_deal:${DEAL_ID}`,
        label: 'Big deal',
        href: `/backend/customers/deals/${DEAL_ID}`,
      },
    ])
  })
})
