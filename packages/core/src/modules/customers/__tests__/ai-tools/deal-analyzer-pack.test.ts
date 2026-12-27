const mockRun = jest.fn()
jest.mock('../../ai-tools/api-operation', () => ({ runCustomerApi: (...args: unknown[]) => mockRun(...args) }))

import './scope-fixture'
import { parseIdsParam } from '@open-mercato/shared/lib/crud/ids'
import dealAnalyzerAiTools, { computeHealthScore, msTodays } from '../../ai-tools/deal-analyzer-pack'
import { knownFeatureIds, makeCtx } from './shared'
import type { CustomersToolContext } from '../../ai-tools/types'

function findTool(name: string) {
  const tool = dealAnalyzerAiTools.find((entry) => entry.name === name)
  if (!tool) throw new Error(`tool ${name} missing`)
  return tool
}

describe('computeHealthScore', () => {
  it('returns 100 for days = 0', () => {
    expect(computeHealthScore(0)).toBe(100)
  })

  it('returns 0 for days >= 30', () => {
    expect(computeHealthScore(30)).toBe(0)
    expect(computeHealthScore(60)).toBe(0)
    expect(computeHealthScore(1000)).toBe(0)
  })

  it('decays linearly between 0 and 30 days', () => {
    expect(computeHealthScore(15)).toBe(50)
    expect(computeHealthScore(6)).toBeCloseTo(80, 5)
    expect(computeHealthScore(24)).toBeCloseTo(20, 5)
  })

  it('clamps negative inputs to 100 (defensive)', () => {
    expect(computeHealthScore(-1)).toBe(100)
  })
})

describe('msTodays', () => {
  it('converts whole days', () => {
    expect(msTodays(86_400_000)).toBe(1)
    expect(msTodays(86_400_000 * 7)).toBe(7)
  })

  it('floors partial days', () => {
    expect(msTodays(86_400_000 + 60_000)).toBe(1)
    expect(msTodays(86_400_000 - 1)).toBe(0)
  })

  it('returns 0 for zero/negative input', () => {
    expect(msTodays(0)).toBe(0)
    expect(msTodays(-1000)).toBe(-1)
  })
})

describe('customers.analyze_deals tool definition', () => {
  const tool = findTool('customers.analyze_deals')

  it('declares existing RBAC features and is not a mutation', () => {
    expect(tool.requiredFeatures).toContain('customers.deals.view')
    for (const feature of tool.requiredFeatures!) {
      expect(knownFeatureIds.has(feature)).toBe(true)
    }
    expect(tool.isMutation).toBeFalsy()
    expect(tool.tags).toEqual(expect.arrayContaining(['read', 'customers', 'analytics']))
  })

  it('enforces input bounds on limit and daysOfActivityWindow', () => {
    const schema = tool.inputSchema as { parse: (input: unknown) => unknown }
    expect(() => schema.parse({ limit: 0 })).toThrow()
    expect(() => schema.parse({ limit: 101 })).toThrow()
    expect(() => schema.parse({ daysOfActivityWindow: 0 })).toThrow()
    expect(() => schema.parse({ daysOfActivityWindow: 366 })).toThrow()
  })
})

describe('customers.analyze_deals handler', () => {
  const tool = findTool('customers.analyze_deals')
  const now = Date.parse('2026-05-08T12:00:00Z')
  const dealId = (index: number) => '45ad0000-0000-4000-8000-' + String(index).padStart(12, '0')
  const daysAgo = (days: number) => new Date(now - days * 86_400_000).toISOString()
  const makeDeal = (index: number, days: number | null = null) => ({
    id: dealId(index), status: 'open', title: 'Deal ' + index, tenant_id: 'tenant-1', organization_id: 'org-1',
    value_amount: String(index * 10), value_currency: 'USD', pipeline_stage: 'Qualification',
    last_contacted_at: days === null ? null : daysAgo(days),
  })
  const analyze = (input: Record<string, unknown> = {}, ctx = makeCtx()) =>
    tool.handler(input, ctx as unknown as CustomersToolContext)

  beforeEach(() => {
    mockRun.mockReset()
    jest.spyOn(Date, 'now').mockReturnValue(now)
  })
  afterEach(() => jest.restoreAllMocks())

  it('uses the CRM completed-contact timestamp, with no inference from deal updates or future tasks', async () => {
    mockRun.mockResolvedValue({ items: [
      { ...makeDeal(1, 0), updated_at: daysAgo(90) },
      { ...makeDeal(2, 15), updated_at: daysAgo(1), next_interaction_at: daysAgo(-1) },
      makeDeal(3),
    ] })
    await expect(analyze()).resolves.toMatchObject({
      totalAnalyzed: 3, stalledCount: 1, windowDays: 30,
      deals: [
        { id: dealId(3), daysSinceLastActivity: 30, lastContactedAt: null, stalled: true },
        { id: dealId(2), daysSinceLastActivity: 15, healthScore: 50, stalled: false },
        { id: dealId(1), daysSinceLastActivity: 0, healthScore: 100, stalled: false },
      ],
    })
    expect(mockRun).toHaveBeenCalledWith(expect.anything(), {
      method: 'GET', path: '/customers/deals',
      query: expect.objectContaining({ page: 1, pageSize: 100, status: 'open,in_progress' }),
    }, tool)
  })

  it('ranks stalled deals beyond the former sample, including when total is only a floor', async () => {
    const rows = Array.from({ length: 100 }, (_, index) => makeDeal(index, 1))
    mockRun.mockResolvedValueOnce({ items: rows, total: 100, totalIsCapped: true })
      .mockResolvedValueOnce({ items: [makeDeal(101, 80), makeDeal(102, 14)] })
    await expect(analyze({ limit: 1, daysOfActivityWindow: 14 })).resolves.toMatchObject({
      deals: [{ id: dealId(102), healthScore: 0 }], totalAnalyzed: 102, stalledCount: 2,
      pageStalledCount: 1, returnedCount: 1, hasMore: true,
    })
    expect(mockRun.mock.calls[1][1].query.page).toBe(2)
  })

  it('ranks tied opportunities in the same currency by exact decimal amounts', async () => {
    mockRun.mockResolvedValue({ items: [
      { ...makeDeal(1), value_amount: '9007199254740992.01' },
      { ...makeDeal(2), value_amount: '9007199254740992.02' },
    ] })
    await expect(analyze({ limit: 1 })).resolves.toMatchObject({
      deals: [{ id: dealId(2), money: { amount: '9007199254740992.02', currencyCode: 'USD' }, valueCurrency: 'USD' }],
    })
  })

  it('keeps global counts when showing a page of healthy results', async () => {
    mockRun.mockResolvedValue({ items: [makeDeal(1, 64), makeDeal(2, 3)] })
    await expect(analyze({ offset: 1, limit: 1, daysOfActivityWindow: 6 })).resolves.toMatchObject({
      totalAnalyzed: 2, stalledCount: 1, returnedCount: 1, pageStalledCount: 0, hasMore: false,
      deals: [{ id: dealId(2), healthScore: 50 }],
    })
  })

  it('narrows every page to the exact selected IDs and rejects empty or malformed selections', async () => {
    const ids = Array.from({ length: 101 }, (_, index) => dealId(index))
    mockRun.mockResolvedValueOnce({ items: [makeDeal(1), makeDeal(500)] })
      .mockResolvedValueOnce({ items: [makeDeal(100)] })
    await expect(analyze({ dealIds: [...ids, ids[1]] })).resolves.toMatchObject({
      totalAnalyzed: 2, deals: [{ id: dealId(100) }, { id: dealId(1) }],
    })
    const url = new URL('http://localhost/api/customers/deals')
    for (const [key, value] of Object.entries(mockRun.mock.calls[0][1].query)) url.searchParams.append(key, String(value))
    expect(parseIdsParam(new URL(new Request(url).url).searchParams.get('ids'))).toEqual(ids.slice(0, 100))
    expect(url.toString().length).toBeLessThan(4096)
    expect(mockRun.mock.calls[1][1].query.ids).toBe(ids[100])
    await expect(analyze({ dealIds: [] })).rejects.toThrow()
    await expect(analyze({ dealIds: ['bad'] })).rejects.toThrow()
  })

  it('distinguishes hidden contact timing from an authorized null and honors canonical open status', async () => {
    mockRun.mockResolvedValue({ items: [
      { ...makeDeal(1), last_contacted_at: undefined },
      { ...makeDeal(2), status: 'won' },
      { ...makeDeal(3), closure_outcome: 'lost' },
      { ...makeDeal(4), closed_at: daysAgo(60) },
      { ...makeDeal(5), status: 'in_progress' },
    ] })
    await expect(analyze()).resolves.toMatchObject({
      totalMatched: 2, recencyUnavailableCount: 1, totalAnalyzed: 1, stalledCount: 1,
      deals: [{ id: dealId(5) }],
    })
  })

  it('preserves stage label filters and forwards exact owner, pipeline, stage and currency filters', async () => {
    mockRun.mockResolvedValue({ items: [
      { ...makeDeal(1), pipeline_stage: 'Meeting' },
      makeDeal(2),
    ] })
    const filters = { ownerUserId: dealId(3), pipelineId: dealId(4), pipelineStageId: dealId(5), valueCurrency: 'USD' }
    await expect(analyze({ ...filters, dealStageFilter: 'qualification' })).resolves.toMatchObject({
      deals: [{ id: dealId(2) }],
    })
    expect(mockRun.mock.calls[0][1].query).toMatchObject(filters)
  })

  it('matches a legacy filter against either a custom status or a stage, without narrowing to open deals', async () => {
    mockRun.mockResolvedValue({ items: [
      { ...makeDeal(1), status: 'awaiting_review' },
      { ...makeDeal(2), status: 'won', pipeline_stage: 'Awaiting_Review', closed_at: daysAgo(1) },
      makeDeal(3),
    ] })
    await expect(analyze({ dealStageFilter: 'awaiting_review' })).resolves.toMatchObject({
      totalAnalyzed: 2, deals: [{ id: dealId(2) }, { id: dealId(1) }],
    })
    expect(mockRun.mock.calls[0][1].query).not.toHaveProperty('status')
  })

  it('preserves status aliases and stage names when a legacy filter is also a status', async () => {
    mockRun.mockResolvedValue({ items: [
      { ...makeDeal(1), status: 'win' },
      { ...makeDeal(2), pipeline_stage: 'Won' },
      makeDeal(3),
    ] })
    await expect(analyze({ dealStageFilter: 'won' })).resolves.toMatchObject({
      deals: [{ id: dealId(2) }, { id: dealId(1) }],
    })
    expect(mockRun.mock.calls[0][1].query).not.toHaveProperty('status')
  })

  it('allows a closed pipeline stage with or without an explicit status', async () => {
    const pipelineStageId = dealId(7)
    mockRun.mockResolvedValue({ items: [{ ...makeDeal(1), status: 'won', pipeline_stage_id: pipelineStageId }] })
    await expect(analyze({ pipelineStageId })).resolves.toMatchObject({ totalAnalyzed: 1 })
    expect(mockRun.mock.calls[0][1].query).not.toHaveProperty('status')
    await expect(analyze({ pipelineStageId, status: 'won' })).resolves.toMatchObject({ totalAnalyzed: 1 })
    expect(mockRun.mock.calls[1][1].query).toMatchObject({ pipelineStageId, status: 'won' })
  })

  it('only reports an explicitly primary, named contact, regardless of link order', async () => {
    const other = { id: dealId(10), label: 'Other', isPrimary: false }
    const primary = { id: dealId(11), label: 'Primary', isPrimary: true }
    mockRun.mockResolvedValue({ items: [
      { ...makeDeal(1), people: [other, primary] },
      { ...makeDeal(2), people: [other, { id: dealId(12), label: 'Unmarked' }] },
      { ...makeDeal(3), people: [{ ...primary, label: '  ' }, other] },
      { ...makeDeal(4), people: [{ ...primary, label: primary.id }] },
    ] })
    await expect(analyze()).resolves.toMatchObject({
      deals: [
        { id: dealId(4), primaryContact: null },
        { id: dealId(3), primaryContact: null },
        { id: dealId(2), primaryContact: null },
        { id: dealId(1), primaryContact: 'Primary' },
      ],
    })
    expect(mockRun).toHaveBeenCalledTimes(1)
  })

  it('enforces tenant and allowed-organization bounds even without a selection', async () => {
    mockRun.mockResolvedValue({ items: [
      makeDeal(1), { ...makeDeal(2), organization_id: 'org-2' }, { ...makeDeal(3), tenant_id: 'other-tenant' },
    ] })
    const ctx = makeCtx({ organizationId: null, allowedOrganizationIds: ['org-1'] })
    await expect(analyze({}, ctx)).resolves.toMatchObject({ deals: [{ id: dealId(1) }], totalAnalyzed: 1 })
    await expect(analyze({}, makeCtx({ organizationId: null, allowedOrganizationIds: [] }))).resolves.toMatchObject({ totalMatched: 0 })
    await expect(analyze({}, makeCtx({ tenantId: null }))).rejects.toThrow()
    expect(mockRun).toHaveBeenCalledTimes(1)
  })
})
