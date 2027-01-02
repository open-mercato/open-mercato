const findWithDecryptionMock = jest.fn()
const runCustomerApiMock = jest.fn()
jest.mock('../../ai-tools/api-operation', () => ({
  runCustomerApi: (...args: unknown[]) => runCustomerApiMock(...args),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => findWithDecryptionMock(...args),
  findOneWithDecryption: jest.fn(),
}))

import { createRecordAccessFixture, type RecordAccessFixtureConfig } from '@open-mercato/shared/lib/access/__fixtures__/recordAccessFixture'
import './scope-fixture'
import addressesTagsAiTools from '../../ai-tools/addresses-tags-pack'
import activitiesTasksAiTools from '../../ai-tools/activities-tasks-pack'
import dealAnalyzerAiTools from '../../ai-tools/deal-analyzer-pack'
import { makeCtx } from './shared'
import type { CustomersAiToolDefinition } from '../../ai-tools/types'

const DEAL_ENTITY = 'customers:customer_deal'
const CUSTOMER_ENTITY = 'customers:customer_entity'
const ENTITY_ID = '0e4a4e66-2894-4f6c-96bb-fdfa32a9177b'
const DEAL_ID = '9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d'

function findTool(tools: CustomersAiToolDefinition[], name: string) {
  const tool = tools.find((entry) => entry.name === name)
  if (!tool) throw new Error(`tool ${name} missing`)
  return tool
}

function makeGovernedCtx(config: RecordAccessFixtureConfig) {
  const fixture = createRecordAccessFixture(config)
  const ctx = makeCtx()
  const em = { find: jest.fn().mockResolvedValue([]), count: jest.fn().mockResolvedValue(0) }
  ctx.container.resolve.mockImplementation((name: string) => {
    if (name === 'em') return em
    if (name === 'moduleConfigService') return undefined
    if (name === 'accessScopeQueryHook') return fixture.queryHook
    if (name === 'accessScopeFieldHook') return fixture.fieldHook
    throw new Error(`unexpected resolve: ${name}`)
  })
  return { ctx, em, fixture }
}

describe('customers AI tools — record access', () => {
  beforeEach(() => {
    runCustomerApiMock.mockReset()
    findWithDecryptionMock.mockReset()
    findWithDecryptionMock.mockResolvedValue([])
  })

  it('customers.analyze_deals drops deals the provider denies', async () => {
    const { ctx, fixture } = makeGovernedCtx({ decisions: { [DEAL_ENTITY]: { kind: 'deny', reason: 'not-shared' } } })
    runCustomerApiMock.mockResolvedValueOnce({ items: [
      { id: DEAL_ID, title: 'Hidden', status: 'open', valueAmount: '10', valueCurrency: 'USD', tenantId: 'tenant-1', organizationId: 'org-1' },
    ] })
    const tool = findTool(dealAnalyzerAiTools, 'customers.analyze_deals')

    const result = (await tool.handler({ daysOfActivityWindow: 30 }, ctx as never)) as { deals: unknown[]; totalAnalyzed: number }

    expect(result.deals).toEqual([])
    expect(result.totalAnalyzed).toBe(0)
    expect(runCustomerApiMock).toHaveBeenCalledTimes(1)
    expect(fixture.decideCalls[0]?.subject).toMatchObject({
      kind: 'principal',
      userId: 'user-1',
      tenantId: 'tenant-1',
      requiredFeatures: tool.requiredFeatures,
    })
  })

  it('customers.list_addresses returns nothing for an unreadable parent record', async () => {
    const { ctx } = makeGovernedCtx({ decisions: { [CUSTOMER_ENTITY]: { kind: 'deny', reason: 'not-shared' } } })
    const tool = findTool(addressesTagsAiTools, 'customers.list_addresses')

    const result = (await tool.handler({ entityType: 'person', entityId: ENTITY_ID }, ctx as never)) as { items: unknown[]; total: number }

    expect(result.items).toEqual([])
    expect(result.total).toBe(0)
    expect(findWithDecryptionMock).not.toHaveBeenCalled()
  })

  it('customers.list_deal_comments returns nothing for an unreadable deal', async () => {
    const { ctx, em } = makeGovernedCtx({ decisions: { [DEAL_ENTITY]: { kind: 'deny', reason: 'not-shared' } } })
    const tool = findTool(activitiesTasksAiTools, 'customers.list_deal_comments')

    const result = (await tool.handler({ dealId: DEAL_ID }, ctx as never)) as { items: unknown[]; total: number }

    expect(result).toMatchObject({ items: [], total: 0 })
    expect(findWithDecryptionMock).not.toHaveBeenCalled()
    expect(em.count).not.toHaveBeenCalled()
  })

  it('customers.list_tasks filters rows whose parent record is unreadable', async () => {
    const { ctx } = makeGovernedCtx({ decisions: { [CUSTOMER_ENTITY]: { kind: 'deny', reason: 'not-shared' } } })
    findWithDecryptionMock
      .mockResolvedValueOnce([
        { id: 'task-1', entity: ENTITY_ID, title: 'Call back', status: 'planned', tenantId: 'tenant-1', organizationId: 'org-1', createdAt: new Date('2026-01-01') },
      ])
      .mockResolvedValueOnce([])
    const tool = findTool(activitiesTasksAiTools, 'customers.list_tasks')

    const result = (await tool.handler({}, ctx as never)) as { items: unknown[] }

    expect(result.items).toEqual([])
  })

  it.each(['hidden', 'masked'] as const)('customers.analyze_deals omits a %s primary contact name', async (level) => {
    const { ctx } = makeGovernedCtx({ fieldLevels: { [CUSTOMER_ENTITY]: { displayName: level } } })
    runCustomerApiMock.mockResolvedValueOnce({ items: [{
      id: DEAL_ID, status: 'open', tenantId: 'tenant-1', organizationId: 'org-1', last_contacted_at: null,
      people: [{ id: ENTITY_ID, label: 'Private contact', isPrimary: true }],
    }] })
    const tool = findTool(dealAnalyzerAiTools, 'customers.analyze_deals')
    await expect(tool.handler({}, ctx as never)).resolves.toMatchObject({ deals: [{ id: DEAL_ID, primaryContact: null }] })
  })

  it('customers.analyze_deals projects valueAmount before ranking so masked values cannot order results', async () => {
    const { ctx, fixture } = makeGovernedCtx({ fieldLevels: { [DEAL_ENTITY]: { valueAmount: 'masked' } } })
    const deals = [
      { id: 'deal-small', title: 'Small', status: 'open', valueAmount: '10', valueCurrency: 'USD', tenantId: 'tenant-1', organizationId: 'org-1' },
      { id: 'deal-large', title: 'Large', status: 'open', valueAmount: '1000', valueCurrency: 'USD', tenantId: 'tenant-1', organizationId: 'org-1' },
    ]
    runCustomerApiMock.mockResolvedValueOnce({ items: deals.map((row) => ({ ...row, last_contacted_at: null })) })
    const tool = findTool(dealAnalyzerAiTools, 'customers.analyze_deals')

    const result = (await tool.handler({ daysOfActivityWindow: 30 }, ctx as never)) as { deals: Array<{ id: string; value: number | null }> }

    expect(result.deals.map((deal) => deal.id)).toEqual(['deal-small', 'deal-large'])
    expect(result.deals.map((deal) => deal.value)).toEqual([null, null])
    expect(fixture.projectCalls.some((call) => call.entityId === DEAL_ENTITY)).toBe(true)
  })

  it('customers.analyze_deals ranks by value when the field is readable', async () => {
    const { ctx } = makeGovernedCtx({ fieldLevels: { [DEAL_ENTITY]: { title: 'editable' } } })
    runCustomerApiMock.mockResolvedValueOnce({ items: [
        { id: 'deal-small', last_contacted_at: null, title: 'Small', status: 'open', valueAmount: '10', valueCurrency: 'USD', tenantId: 'tenant-1', organizationId: 'org-1' },
        { id: 'deal-large', last_contacted_at: null, title: 'Large', status: 'open', valueAmount: '1000', valueCurrency: 'USD', tenantId: 'tenant-1', organizationId: 'org-1' },
    ] })
    const tool = findTool(dealAnalyzerAiTools, 'customers.analyze_deals')

    const result = (await tool.handler({ daysOfActivityWindow: 30 }, ctx as never)) as { deals: Array<{ id: string; value: number | null }> }

    expect(result.deals.map((deal) => [deal.id, deal.value])).toEqual([['deal-large', 1000], ['deal-small', 10]])
  })

  it('customers.list_addresses projects address fields through the field hook', async () => {
    const { ctx } = makeGovernedCtx({ fieldLevels: { 'customers:customer_address': { city: 'hidden', postalCode: 'masked' } } })
    findWithDecryptionMock.mockResolvedValueOnce([
      { id: 'addr-1', tenantId: 'tenant-1', organizationId: 'org-1', addressLine1: '1 First Street', city: 'Paris', postalCode: '75001', isPrimary: true, createdAt: new Date('2024-01-01') },
    ])
    const tool = findTool(addressesTagsAiTools, 'customers.list_addresses')

    const result = (await tool.handler({ entityType: 'person', entityId: ENTITY_ID }, ctx as never)) as { items: Array<Record<string, unknown>> }

    expect(result.items[0]).not.toHaveProperty('city')
    expect(result.items[0].postalCode).toBe('••••')
    expect(result.items[0].addressLine1).toBe('1 First Street')
  })

  it('customers.list_tasks drops interaction rows the customer_interaction decision denies', async () => {
    const { ctx } = makeGovernedCtx({ decisions: { 'customers:customer_interaction': { kind: 'deny', reason: 'not-shared' } } })
    findWithDecryptionMock
      .mockResolvedValueOnce([
        { id: 'task-1', title: 'Call back', status: 'planned', tenantId: 'tenant-1', organizationId: 'org-1', createdAt: new Date('2026-01-01') },
      ])
      .mockResolvedValueOnce([])
    const tool = findTool(activitiesTasksAiTools, 'customers.list_tasks')

    const result = (await tool.handler({}, ctx as never)) as { items: unknown[] }

    expect(result.items).toEqual([])
  })

  it('leaves reads unchanged without a provider', async () => {
    const ctx = makeCtx()
    findWithDecryptionMock.mockResolvedValueOnce([
      { id: 'addr-1', tenantId: 'tenant-1', organizationId: 'org-1', addressLine1: '1 First Street', isPrimary: true, createdAt: new Date('2024-01-01') },
    ])
    const tool = findTool(addressesTagsAiTools, 'customers.list_addresses')

    const result = (await tool.handler({ entityType: 'person', entityId: ENTITY_ID }, ctx as never)) as { items: Array<{ id: string }> }

    expect(result.items.map((item) => item.id)).toEqual(['addr-1'])
  })
})
