/** @jest-environment node */

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const secondOrgId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const userId = '33333333-3333-4333-8333-333333333333'
const ownerA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const ownerB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const ownerIdle = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const pipelineId = '44444444-4444-4444-8444-444444444444'
const otherPipelineId = '45454545-4545-4545-8545-454545454545'
const secondOrgPipelineId = '46464646-4646-4646-8646-464646464646'
const stageEarly = '55555555-5555-4555-8555-555555555555'
const stageLate = '56565656-5656-4656-8656-565656565656'
const stageEmpty = '57575757-5757-4757-8757-575757575757'
const secondOrgStageActive = '58585858-5858-4858-8858-585858585858'
const secondOrgStageEmpty = '59595959-5959-4959-8959-595959595959'
const companyId = '77777777-7777-4777-8777-777777777777'
const personId = '88888888-8888-4888-8888-888888888888'

const getAuthMock = jest.fn()
const resolveScopeMock = jest.fn()
const resolveFeatureScopedOrganizationIdsMock = jest.fn()
const findWithDecryptionMock = jest.fn()
const rbacMock: {
  userHasAllFeatures: jest.Mock
  resolveFeatureOrganizationAccess?: jest.Mock
} = { userHasAllFeatures: jest.fn() }
const queryMock = jest.fn()
const getModuleConfigRecordMock = jest.fn()

const fetchOpenActivityCountsMock = jest.fn()
const em: { getConnection: jest.Mock; getKysely?: jest.Mock; find?: jest.Mock } = {
  getConnection: jest.fn(() => ({ execute: jest.fn(async () => []) })),
}
const container = {
  resolve: jest.fn((name: string) => {
    if (name === 'em') return em
    if (name === 'queryEngine') return { query: queryMock }
    if (name === 'moduleConfigService') return { getRecord: getModuleConfigRecordMock }
    if (name === 'rbacService') return rbacMock
    throw new Error(`Unexpected container resolve: ${name}`)
  }),
}

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => getAuthMock(...args),
}))
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => container),
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => findWithDecryptionMock(...args),
}))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (...args: unknown[]) => resolveScopeMock(...args),
  resolveFeatureScopedOrganizationIds: (...args: unknown[]) => resolveFeatureScopedOrganizationIdsMock(...args),
}))
jest.mock('../../../../lib/dealsTimelineActivities', () => ({
  fetchOpenActivityCounts: (...args: unknown[]) => fetchOpenActivityCountsMock(...args),
}))
jest.mock('../../../utils', () => {
  const actual = jest.requireActual('../../../utils')
  return { ...actual, findMatchingEntityIdsBySearchTokensAcrossSources: jest.fn() }
})

import {
  GET,
  TIMELINE_AMOUNTS_COLUMN_ROW_CAP,
  TIMELINE_COLUMN_CAP,
  TIMELINE_FILTER_QUERY_FIELDS,
  TIMELINE_RESPONSE_CARD_CAP,
  mergeFieldCondition,
  pickTimelineFilterQuery,
} from '../route'
import { findMatchingEntityIdsBySearchTokensAcrossSources } from '../../../utils'
import {
  CustomerDeal,
  CustomerDealCompanyLink,
  CustomerDealPersonLink,
  CustomerDictionaryEntry,
  CustomerPipeline,
  CustomerPipelineStage,
} from '../../../../data/entities'
import { addDays, alignToBucketStart, toUtcDateKey } from '../../../../lib/dealsTimeline'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import type { DealTimelineCellResponse, DealTimelineResponse } from '../../../../lib/dealsTimelineTypes'

type FakeDeal = {
  id: string
  title: string
  status: string
  owner_user_id: string | null
  pipeline_id: string | null
  pipeline_stage_id: string | null
  pipeline_stage: string | null
  expected_close_at: string | null
  organization_id: string
  value_amount: string | null
  value_currency: string | null
  probability: number | null
}

const findMatchingMock = findMatchingEntityIdsBySearchTokensAcrossSources as jest.Mock

let deals: FakeDeal[] = []
let dealCounter = 0

function dealId(): string {
  dealCounter += 1
  return `00000000-0000-4000-8000-${String(dealCounter).padStart(12, '0')}`
}

function makeDeal(overrides: Partial<FakeDeal>): FakeDeal {
  return {
    id: dealId(),
    title: 'Deal',
    status: 'open',
    owner_user_id: ownerA,
    pipeline_id: pipelineId,
    pipeline_stage_id: stageEarly,
    pipeline_stage: 'Qualify',
    expected_close_at: null,
    organization_id: organizationId,
    value_amount: '1000.00',
    value_currency: 'EUR',
    probability: 40,
    ...overrides,
  }
}

function asComparable(value: unknown): unknown {
  if (value instanceof Date) return value.getTime()
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value)) return new Date(value).getTime()
  return value
}

function matchesCondition(fieldValue: unknown, condition: unknown): boolean {
  if (condition === null || typeof condition !== 'object' || condition instanceof Date || Array.isArray(condition)) {
    return asComparable(fieldValue) === asComparable(condition)
  }
  const value = asComparable(fieldValue)
  return Object.entries(condition as Record<string, unknown>).every(([operator, operand]) => {
    const target = asComparable(operand)
    switch (operator) {
      case '$eq':
        return operand === null ? fieldValue === null : value === target
      case '$ne':
        return operand === null ? fieldValue !== null : value !== target
      case '$in':
        return (operand as unknown[]).includes(fieldValue)
      case '$nin':
        return !(operand as unknown[]).includes(fieldValue)
      case '$gte':
        return fieldValue !== null && (value as number) >= (target as number)
      case '$gt':
        return fieldValue !== null && (value as number) > (target as number)
      case '$lt':
        return fieldValue !== null && (value as number) < (target as number)
      case '$lte':
        return fieldValue !== null && (value as number) <= (target as number)
      default:
        throw new Error(`Unsupported operator ${operator}`)
    }
  })
}

function matchesFilters(deal: FakeDeal, filters: Record<string, unknown>): boolean {
  return Object.entries(filters).every(([field, condition]) => {
    if (field === '$and') return (condition as Array<Record<string, unknown>>).every((entry) => matchesFilters(deal, entry))
    return matchesCondition((deal as unknown as Record<string, unknown>)[field], condition)
  })
}

type QueryArgs = {
  fields: string[]
  sort?: Array<{ field: string; dir: string }>
  page: { page: number; pageSize: number }
  filters: Record<string, unknown>
  organizationIds?: string[]
}

function fakeQuery(_entity: string, args: QueryArgs) {
  let rows = deals.filter((deal) => {
    if (args.organizationIds && !args.organizationIds.includes(deal.organization_id)) return false
    return matchesFilters(deal, args.filters)
  })
  for (const sort of [...(args.sort ?? [])].reverse()) {
    rows = [...rows].sort((left, right) => {
      const leftValue = String((left as unknown as Record<string, unknown>)[sort.field] ?? '')
      const rightValue = String((right as unknown as Record<string, unknown>)[sort.field] ?? '')
      const order = leftValue.localeCompare(rightValue)
      return sort.dir === 'desc' ? -order : order
    })
  }
  const start = (args.page.page - 1) * args.page.pageSize
  return Promise.resolve({ items: rows.slice(start, start + args.page.pageSize), total: rows.length })
}

function readInIds(where: Record<string, unknown>, key: string): string[] {
  const condition = where[key] as { $in?: string[]; id?: { $in?: string[] } } | undefined
  return condition?.$in ?? condition?.id?.$in ?? []
}

function fakeFind(_em: unknown, entity: unknown, where: Record<string, unknown>) {
  if (entity === CustomerDeal) {
    const ids = readInIds(where, 'id')
    return Promise.resolve(
      deals
        .filter((deal) => ids.includes(deal.id))
        .map((deal) => ({
          id: deal.id,
          tenantId,
          organizationId: deal.organization_id,
          title: `${deal.title} (decrypted)`,
          status: deal.status,
          valueAmount: deal.value_amount,
          valueCurrency: 'EUR',
          probability: 40,
          expectedCloseAt: deal.expected_close_at ? new Date(deal.expected_close_at) : null,
          pipelineId: deal.pipeline_id,
          pipelineStageId: deal.pipeline_stage_id,
          pipelineStage: deal.pipeline_stage,
          ownerUserId: deal.owner_user_id,
          updatedAt: new Date('2026-10-01T10:00:00.000Z'),
        })),
    )
  }
  if (entity === CustomerDealCompanyLink) {
    const ids = readInIds(where, 'deal')
    return Promise.resolve(ids.map((id) => ({ deal: { id }, company: { id: companyId, displayName: 'Veridian Labs' } })))
  }
  if (entity === CustomerDealPersonLink) {
    const ids = readInIds(where, 'deal')
    return Promise.resolve(ids.map((id) => ({ deal: { id }, person: { id: personId, displayName: 'Ingrid Malmberg' } })))
  }
  if (entity === CustomerPipeline) {
    const orgIds = readInIds(where, 'organizationId')
    return Promise.resolve([
      { id: pipelineId, name: 'Sales', isDefault: true, organizationId },
      { id: otherPipelineId, name: 'Partners', isDefault: false, organizationId },
      { id: secondOrgPipelineId, name: 'Secret Org Pipeline', isDefault: true, organizationId: secondOrgId },
    ].filter((pipeline) => {
      if (orgIds.length > 0 && !orgIds.includes(pipeline.organizationId)) return false
      const ids = readInIds(where, 'id')
      return ids.length === 0 || ids.includes(pipeline.id)
    }))
  }
  if (entity === CustomerPipelineStage) {
    const orgIds = readInIds(where, 'organizationId')
    const pipelineIds = readInIds(where, 'pipelineId')
    return Promise.resolve([
      { id: stageLate, pipelineId, label: 'Negotiate', order: 2, organizationId },
      { id: stageEarly, pipelineId, label: 'Qualify', order: 1, organizationId },
      { id: stageEmpty, pipelineId, label: 'Contract', order: 3, organizationId },
      { id: secondOrgStageActive, pipelineId: secondOrgPipelineId, label: 'Secret Stage', order: 1, organizationId: secondOrgId },
      { id: secondOrgStageEmpty, pipelineId: secondOrgPipelineId, label: 'Secret Empty', order: 2, organizationId: secondOrgId },
    ].filter((stage) => {
      if (orgIds.length > 0 && !orgIds.includes(stage.organizationId)) return false
      return pipelineIds.includes(stage.pipelineId)
    }))
  }
  if (entity === CustomerDictionaryEntry) {
    const orgIds = readInIds(where, 'organizationId')
    return Promise.resolve([
      { normalizedValue: 'qualify', color: 'success', organizationId },
      { normalizedValue: 'secret stage', color: 'danger', organizationId: secondOrgId },
    ].filter((entry) => orgIds.length === 0 || orgIds.includes(entry.organizationId)))
  }
  return Promise.resolve([])
}

const today = toUtcDateKey(new Date()) as string
const thisWeek = alignToBucketStart(today, 'week')
const lastWeek = addDays(thisWeek, -7)
const nextWeek = addDays(thisWeek, 7)

async function callTimeline(
  query: string,
  auth: AuthContext = { sub: userId, tenantId, orgId: organizationId },
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await GET(new Request(`https://example.test/api/customers/deals/timeline?${query}`), { auth })
  return { status: response.status, body: (await response.json()) as Record<string, unknown> }
}

async function grid(query: string): Promise<DealTimelineResponse> {
  const result = await callTimeline(query)
  expect(result.status).toBe(200)
  return result.body as unknown as DealTimelineResponse
}

describe('customers deals timeline route', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    deals = []
    dealCounter = 0
    getAuthMock.mockResolvedValue({ sub: userId, tenantId, orgId: organizationId })
    resolveScopeMock.mockResolvedValue({ tenantId, filterIds: [organizationId] })
    findWithDecryptionMock.mockImplementation(fakeFind)
    queryMock.mockImplementation(fakeQuery)
    getModuleConfigRecordMock.mockReset().mockResolvedValue(null)
    rbacMock.userHasAllFeatures.mockResolvedValue(true)
    delete rbacMock.resolveFeatureOrganizationAccess
    resolveFeatureScopedOrganizationIdsMock.mockReset().mockResolvedValue(null)
    findMatchingMock.mockResolvedValue(null)
    delete em.getKysely
    delete em.find
    fetchOpenActivityCountsMock.mockResolvedValue(new Map())
  })

  it('uses dispatcher authentication without resolving it again', async () => {
    expect((await callTimeline('')).status).toBe(200)
    expect(getAuthMock).not.toHaveBeenCalled()
  })

  it('groups deals into owner lanes and week cells with date-then-id ordering', async () => {
    deals = [
      makeDeal({ expected_close_at: addDays(thisWeek, 2) }),
      makeDeal({ expected_close_at: addDays(thisWeek, 1) }),
      makeDeal({ expected_close_at: addDays(thisWeek, 1) }),
      makeDeal({ expected_close_at: addDays(nextWeek, 0) }),
      makeDeal({ owner_user_id: ownerB, expected_close_at: addDays(lastWeek, 3) }),
    ]
    const body = await grid(`from=${lastWeek}&perCell=2`)
    expect(body.from).toBe(lastWeek)
    expect(body.columns).toHaveLength(5)
    expect(body.columns[1]).toMatchObject({ from: thisWeek, total: 3, truncated: false, isCurrent: true })
    const laneA = body.lanes.find((lane) => lane.key === ownerA)
    expect(laneA?.total).toBe(4)
    expect(laneA?.owner).toEqual({ id: ownerA })
    const busy = laneA?.cells[1]
    expect(busy?.total).toBe(3)
    expect(busy?.items.map((item) => item.id)).toEqual([deals[1].id, deals[2].id])
    expect(busy?.items[0]).toMatchObject({
      title: 'Deal (decrypted)',
      valueAmount: 1000,
      expectedCloseAt: addDays(thisWeek, 1),
      primaryCompany: { id: companyId, label: 'Veridian Labs' },
      primaryPerson: { id: personId, label: 'Ingrid Malmberg' },
      pipelineStage: 'Qualify',
    })
    expect(body.lanes.find((lane) => lane.key === ownerB)?.cells[0].total).toBe(1)
  })

  it('counts a deal on a column boundary exactly once', async () => {
    deals = [makeDeal({ expected_close_at: nextWeek })]
    const body = await grid(`from=${lastWeek}`)
    const totals = body.columns.map((column) => column.total)
    expect(totals).toEqual([0, 0, 1, 0, 0])
  })

  it.each(['grid', 'cell'])('checks %s card associations in each deal organization', async (mode) => {
    resolveScopeMock.mockResolvedValue({ tenantId, filterIds: [organizationId, secondOrgId] })
    deals = [
      makeDeal({ expected_close_at: thisWeek }),
      makeDeal({ expected_close_at: thisWeek, organization_id: secondOrgId }),
    ]
    rbacMock.userHasAllFeatures.mockImplementation(async (_actor, features: string[], scope: { organizationId: string }) =>
      scope.organizationId === organizationId
        ? features.includes('customers.people.view')
        : features.includes('customers.companies.view'),
    )
    const query = `from=${lastWeek}`
    const items = mode === 'grid'
      ? (await grid(query)).lanes[0].cells[1].items
      : ((await callTimeline(`${query}&cellLane=${ownerA}&cellColumn=1`)).body as unknown as DealTimelineCellResponse).items
    expect(items).toMatchObject([
      { id: deals[0].id, primaryPerson: { id: personId, label: 'Ingrid Malmberg' }, primaryCompany: null },
      { id: deals[1].id, primaryPerson: null, primaryCompany: { id: companyId, label: 'Veridian Labs' } },
    ])
  })

  it('adds selected owners without deals and keeps the unassigned lane last', async () => {
    deals = [
      makeDeal({ owner_user_id: null, expected_close_at: thisWeek }),
      makeDeal({ owner_user_id: ownerB, expected_close_at: thisWeek }),
    ]
    const body = await grid(`from=${lastWeek}&ownerUserId=${ownerB}&ownerUserId=${ownerIdle}`)
    expect(body.lanes.map((lane) => lane.key)).toEqual([ownerB, ownerIdle])
    const all = await grid(`from=${lastWeek}`)
    expect(all.lanes.map((lane) => lane.key)).toEqual([ownerB, '__unassigned'])
    expect(all.lanes[1].owner).toBeNull()
  })

  it('builds stage lanes in pipeline order with empty stages and tones when pipelines are visible', async () => {
    deals = [
      makeDeal({ pipeline_stage_id: stageLate, pipeline_stage: 'Negotiate', expected_close_at: thisWeek }),
      makeDeal({ pipeline_stage_id: null, pipeline_stage: null, expected_close_at: thisWeek }),
    ]
    const body = await grid(`from=${lastWeek}&groupBy=stage&pipelineId=${pipelineId}`)
    expect(body.lanes.map((lane) => lane.key)).toEqual([stageEarly, stageLate, stageEmpty, `__nostage:${pipelineId}`])
    expect(body.lanes[0].stage).toMatchObject({ label: 'Qualify', tone: 'success', order: 1, pipelineName: 'Sales' })
    expect(body.lanes[2].total).toBe(0)
    expect(rbacMock.userHasAllFeatures).toHaveBeenCalledWith(userId, ['customers.pipelines.view'], expect.objectContaining({ tenantId }))
  })

  it('derives stage lanes from the window without pipeline metadata when pipelines are hidden', async () => {
    rbacMock.userHasAllFeatures.mockResolvedValue(false)
    deals = [
      makeDeal({ pipeline_stage_id: stageLate, pipeline_stage: 'Negotiate', expected_close_at: thisWeek }),
      makeDeal({ pipeline_stage_id: stageEarly, pipeline_stage: 'Qualify', expected_close_at: thisWeek }),
    ]
    const body = await grid(`from=${lastWeek}&groupBy=stage`)
    expect(body.lanes.map((lane) => lane.key)).toEqual([stageLate, stageEarly])
    expect(body.lanes[0].stage).toEqual({ label: 'Negotiate', pipelineId })
    expect(findWithDecryptionMock.mock.calls.some(([, entity]) => entity === CustomerPipeline)).toBe(false)
  })

  it.each([
    ['permitted organization first', [organizationId, secondOrgId]],
    ['permitted organization second', [secondOrgId, organizationId]],
  ])('scopes stage lane metadata to organizations with customers.pipelines.view (%s)', async (_label, filterIds) => {
    resolveScopeMock.mockResolvedValue({ tenantId, filterIds })
    rbacMock.userHasAllFeatures.mockImplementation(async (_actor, features: string[], scope: { organizationId: string | null }) => {
      if (features.includes('customers.pipelines.view')) return scope.organizationId === organizationId
      return true
    })
    deals = [
      makeDeal({ pipeline_stage_id: stageEarly, pipeline_stage: 'Qualify', expected_close_at: thisWeek, organization_id: organizationId }),
      makeDeal({
        pipeline_id: secondOrgPipelineId,
        pipeline_stage_id: secondOrgStageActive,
        pipeline_stage: 'Secret Stage',
        expected_close_at: thisWeek,
        organization_id: secondOrgId,
      }),
      makeDeal({
        pipeline_id: secondOrgPipelineId,
        pipeline_stage_id: null,
        pipeline_stage: null,
        expected_close_at: thisWeek,
        organization_id: secondOrgId,
      }),
    ]

    const body = await grid(`from=${lastWeek}&groupBy=stage`)
    expect(body.lanes.map((lane) => lane.key)).toEqual([
      stageEarly,
      stageLate,
      stageEmpty,
      secondOrgStageActive,
      `__nostage:${secondOrgPipelineId}`,
    ])
    expect(body.lanes.find((lane) => lane.key === stageEarly)?.stage).toEqual({
      label: 'Qualify',
      pipelineId,
      order: 1,
      tone: 'success',
      pipelineName: 'Sales',
    })
    expect(body.lanes.find((lane) => lane.key === secondOrgStageEmpty)).toBeUndefined()
    expect(body.lanes.find((lane) => lane.key === secondOrgStageActive)?.stage).toEqual({
      label: 'Secret Stage',
      pipelineId: secondOrgPipelineId,
    })
    expect(body.lanes.find((lane) => lane.key === `__nostage:${secondOrgPipelineId}`)?.stage).toEqual({
      label: '',
      pipelineId: secondOrgPipelineId,
    })

    for (const entity of [CustomerPipeline, CustomerPipelineStage, CustomerDictionaryEntry]) {
      const call = findWithDecryptionMock.mock.calls.find(([, target]) => target === entity)
      expect(call?.[2]).toMatchObject({ tenantId, organizationId: { $in: [organizationId] } })
      expect(call?.[4]).toEqual({ tenantId, organizationId })
    }
  })

  it.each([
    ['permitted organization first', [organizationId, secondOrgId]],
    ['permitted organization second', [secondOrgId, organizationId]],
  ])('uses feature-scoped organization access in multi-org mode (%s)', async (_label, filterIds) => {
    resolveScopeMock.mockResolvedValue({ tenantId, filterIds })
    rbacMock.resolveFeatureOrganizationAccess = jest.fn()
    em.find = jest.fn()
    resolveFeatureScopedOrganizationIdsMock.mockResolvedValue([organizationId])
    deals = [
      makeDeal({ pipeline_stage_id: stageEarly, pipeline_stage: 'Qualify', expected_close_at: thisWeek, organization_id: organizationId }),
      makeDeal({
        pipeline_id: secondOrgPipelineId,
        pipeline_stage_id: secondOrgStageActive,
        pipeline_stage: 'Secret Stage',
        expected_close_at: thisWeek,
        organization_id: secondOrgId,
      }),
    ]

    const body = await grid(`from=${lastWeek}&groupBy=stage`)
    expect(resolveFeatureScopedOrganizationIdsMock).toHaveBeenCalledWith(expect.objectContaining({
      subject: userId,
      tenantId,
      organizationIds: filterIds,
      requiredFeatures: ['customers.pipelines.view'],
    }))
    expect(body.lanes.map((lane) => lane.key)).toEqual([stageEarly, stageLate, stageEmpty, secondOrgStageActive])
    expect(body.lanes.find((lane) => lane.key === secondOrgStageEmpty)).toBeUndefined()
    expect(body.lanes.find((lane) => lane.key === secondOrgStageActive)?.stage).toEqual({
      label: 'Secret Stage',
      pipelineId: secondOrgPipelineId,
    })
  })

  it('scopes stage lane metadata under all-organizations when pipelines view is org-restricted', async () => {
    resolveScopeMock.mockResolvedValue({ tenantId, filterIds: null })
    rbacMock.resolveFeatureOrganizationAccess = jest.fn()
    em.find = jest.fn()
    resolveFeatureScopedOrganizationIdsMock.mockResolvedValue([organizationId])
    deals = [
      makeDeal({ pipeline_stage_id: stageEarly, pipeline_stage: 'Qualify', expected_close_at: thisWeek, organization_id: organizationId }),
      makeDeal({
        pipeline_id: secondOrgPipelineId,
        pipeline_stage_id: secondOrgStageActive,
        pipeline_stage: 'Secret Stage',
        expected_close_at: thisWeek,
        organization_id: secondOrgId,
      }),
    ]

    const body = await grid(`from=${lastWeek}&groupBy=stage`)
    expect(resolveFeatureScopedOrganizationIdsMock).toHaveBeenCalledWith(expect.objectContaining({
      subject: userId,
      tenantId,
      organizationIds: null,
      requiredFeatures: ['customers.pipelines.view'],
    }))
    expect(body.lanes.map((lane) => lane.key)).toEqual([stageEarly, stageLate, stageEmpty, secondOrgStageActive])
    expect(body.lanes.find((lane) => lane.key === secondOrgStageEmpty)).toBeUndefined()
    expect(body.lanes.find((lane) => lane.key === secondOrgStageActive)?.stage).toEqual({
      label: 'Secret Stage',
      pipelineId: secondOrgPipelineId,
    })
  })

  it('loads all tenant stage lane metadata under all-organizations only when pipelines view is unrestricted', async () => {
    resolveScopeMock.mockResolvedValue({ tenantId, filterIds: null })
    rbacMock.resolveFeatureOrganizationAccess = jest.fn()
    em.find = jest.fn()
    resolveFeatureScopedOrganizationIdsMock.mockResolvedValue(null)
    deals = [makeDeal({ pipeline_stage_id: stageEarly, pipeline_stage: 'Qualify', expected_close_at: thisWeek })]

    const body = await grid(`from=${lastWeek}&groupBy=stage`)
    expect(body.lanes.map((lane) => lane.key)).toContain(stageEarly)
    expect(body.lanes.map((lane) => lane.key)).toContain(secondOrgStageActive)
    expect(body.lanes.map((lane) => lane.key)).toContain(secondOrgStageEmpty)
  })

  it('fails closed under all-organizations when feature-scoped org resolution is unavailable', async () => {
    resolveScopeMock.mockResolvedValue({ tenantId, filterIds: null })
    deals = [
      makeDeal({
        pipeline_id: secondOrgPipelineId,
        pipeline_stage_id: secondOrgStageActive,
        pipeline_stage: 'Secret Stage',
        expected_close_at: thisWeek,
        organization_id: secondOrgId,
      }),
    ]

    const body = await grid(`from=${lastWeek}&groupBy=stage`)
    expect(body.lanes.map((lane) => lane.key)).toEqual([secondOrgStageActive])
    expect(body.lanes[0].stage).toEqual({ label: 'Secret Stage', pipelineId: secondOrgPipelineId })
    expect(findWithDecryptionMock.mock.calls.some(([, entity]) => entity === CustomerPipeline)).toBe(false)
  })

  it('falls back to restricted stage lanes when no organization in multi-org scope grants customers.pipelines.view', async () => {
    resolveScopeMock.mockResolvedValue({ tenantId, filterIds: [organizationId, secondOrgId] })
    rbacMock.userHasAllFeatures.mockImplementation(async (_actor, features: string[]) => !features.includes('customers.pipelines.view'))
    deals = [
      makeDeal({ pipeline_stage_id: stageEarly, pipeline_stage: 'Qualify', expected_close_at: thisWeek, organization_id: organizationId }),
      makeDeal({
        pipeline_id: secondOrgPipelineId,
        pipeline_stage_id: secondOrgStageActive,
        pipeline_stage: 'Secret Stage',
        expected_close_at: thisWeek,
        organization_id: secondOrgId,
      }),
    ]

    const body = await grid(`from=${lastWeek}&groupBy=stage`)
    expect(body.lanes.map((lane) => lane.key)).toEqual([stageEarly, secondOrgStageActive])
    expect(body.lanes.every((lane) => lane.stage?.pipelineName === undefined && lane.stage?.order === undefined)).toBe(true)
    expect(findWithDecryptionMock.mock.calls.some(([, entity]) => entity === CustomerPipeline)).toBe(false)
  })

  it('excludes closed deals by default including aliases, and honours an explicit status', async () => {
    deals = [
      makeDeal({ status: 'open', expected_close_at: thisWeek }),
      makeDeal({ status: 'won', expected_close_at: thisWeek }),
      makeDeal({ status: 'loose', expected_close_at: thisWeek }),
      makeDeal({ status: 'win', expected_close_at: thisWeek }),
    ]
    expect((await grid(`from=${lastWeek}`)).columns[1].total).toBe(1)
    expect((await grid(`from=${lastWeek}&excludeClosed=false`)).columns[1].total).toBe(4)
    const won = await grid(`from=${lastWeek}&status=win&excludeClosed=true`)
    expect(won.columns[1].total).toBe(2)
  })

  it('uses scoped tenant aliases for hidden deals, explicit status and won totals', async () => {
    getModuleConfigRecordMock.mockResolvedValue({
      value: { won: ['Signed'], lost: ['Declined'], closed: ['Archived'] },
      source: 'tenant',
      tenantId,
      updatedAt: '2026-11-20T00:00:00Z',
    })
    const storedWon = '  sIgNeD  '
    const readStoredStatuses = jest.fn(async () => [{ status: storedWon }])
    em.getConnection.mockReturnValue({ execute: readStoredStatuses })
    deals = [
      makeDeal({ status: 'open', expected_close_at: thisWeek, value_amount: '20', probability: 50 }),
      makeDeal({ status: storedWon, expected_close_at: thisWeek, value_amount: '30' }),
      makeDeal({ status: 'Archived', expected_close_at: thisWeek, value_amount: '40' }),
    ]

    try {
      expect((await grid(`from=${lastWeek}`)).columns[1].total).toBe(1)
      expect((await grid(`from=${lastWeek}&status=win`)).columns[1].total).toBe(1)
      const all = await grid(`from=${lastWeek}&excludeClosed=false`)
      expect(all.columns[1].amounts).toEqual([{ currency: 'EUR', open: 20, weighted: 10, won: 30 }])
      expect(getModuleConfigRecordMock).toHaveBeenCalledWith('customers', 'dealStatusVocabulary', { tenantId })
      expect(readStoredStatuses).toHaveBeenCalledWith(expect.stringContaining('tenant_id = ?'), expect.arrayContaining([
        tenantId, organizationId, 'signed', 'archived',
      ]))
    } finally {
      em.getConnection.mockReturnValue({ execute: jest.fn(async () => []) })
    }
  })

  it('keeps builder status and close-date conditions when merging', () => {
    const merged = mergeFieldCondition({ status: { $in: ['open', 'win'] } }, 'status', { $nin: ['win'] })
    expect(merged.status).toEqual({ $in: ['open', 'win'], $nin: ['win'] })
    const collided = mergeFieldCondition({ expected_close_at: { $gte: new Date('2026-01-01') } }, 'expected_close_at', { $gte: new Date('2026-02-01'), $lt: new Date('2026-03-01') })
    expect(collided.expected_close_at).toEqual({ $gte: new Date('2026-01-01') })
    expect(collided.$and).toEqual([{ expected_close_at: { $gte: new Date('2026-02-01'), $lt: new Date('2026-03-01') } }])
  })

  it('flags a capped column as truncated with an exact total and partial lanes', async () => {
    deals = Array.from({ length: TIMELINE_COLUMN_CAP + 5 }, () => makeDeal({ expected_close_at: thisWeek }))
    const body = await grid(`from=${lastWeek}`)
    expect(body.columns[1]).toMatchObject({ total: TIMELINE_COLUMN_CAP + 5, truncated: true })
    expect(body.truncated).toBe(true)
    expect(body.lanes[0].partial).toBe(true)
    expect(body.lanes[0].cells[1]).toMatchObject({ total: TIMELINE_COLUMN_CAP, partial: true })
    expect(body.lanes[0].cells[0].partial).toBe(false)
  })

  it('caps the decrypted cards per response and keeps exact totals on emptied cells', async () => {
    const owners = Array.from({ length: 70 }, (_, index) => `eeeeeeee-eeee-4eee-8eee-${String(index).padStart(12, '0')}`)
    deals = owners.flatMap((owner) => [0, 1, 2, 3].map((week) => makeDeal({ owner_user_id: owner, expected_close_at: addDays(lastWeek, week * 7) })))
    const body = await grid(`from=${lastWeek}&perCell=1`)
    const cards = body.lanes.reduce((sum, lane) => sum + lane.cells.reduce((inner, cell) => inner + cell.items.length, 0), 0)
    expect(cards).toBe(TIMELINE_RESPONSE_CARD_CAP)
    expect(body.cardsTruncated).toBe(true)
    const lastLane = body.lanes[body.lanes.length - 1]
    expect(lastLane.cells[0]).toMatchObject({ total: 1, items: [] })
  })

  it('shares the card cap across lanes so no lane is starved', async () => {
    const owners = [ownerA, ownerB, ownerIdle, 'eeeeeeee-eeee-4eee-8eee-000000000001']
    deals = owners.flatMap((owner) =>
      Array.from({ length: 8 }, (_, week) => week).flatMap((week) =>
        Array.from({ length: 10 }, () => makeDeal({ owner_user_id: owner, expected_close_at: addDays(lastWeek, week * 7) })),
      ),
    )
    const body = await grid(`from=${lastWeek}&columns=8&perCell=10`)
    const cards = body.lanes.reduce((sum, lane) => sum + lane.cells.reduce((inner, cell) => inner + cell.items.length, 0), 0)
    expect(cards).toBe(TIMELINE_RESPONSE_CARD_CAP)
    expect(body.cardsTruncated).toBe(true)
    for (const lane of body.lanes) {
      expect(lane.cells.every((cell) => cell.items.length >= 7)).toBe(true)
    }
  })

  it('surfaces a capped count from any light or side query', async () => {
    deals = [makeDeal({ expected_close_at: thisWeek }), makeDeal({ expected_close_at: null })]
    expect((await grid(`from=${lastWeek}`)).countsCapped).toBe(false)
    queryMock.mockImplementation(async (entity: string, args: QueryArgs) => {
      const result = await fakeQuery(entity, args)
      const undated = (args.filters.expected_close_at as { $eq?: unknown } | undefined)?.$eq === null
      return undated ? { ...result, meta: { listCountCapWarning: { entity, cap: 10000 } } } : result
    })
    const body = await grid(`from=${lastWeek}`)
    expect(body.countsCapped).toBe(true)
    expect(body.undatedCountCapped).toBe(true)
    expect(body.overdueBefore.countCapped).toBe(false)
    expect(body.columns.every((column) => column.countCapped === false)).toBe(true)
  })

  it('flags a capped overdue count and ignores caps reported by the existence side queries', async () => {
    const futureFrom = addDays(thisWeek, 70)
    deals = [makeDeal({ expected_close_at: lastWeek }), makeDeal({ expected_close_at: null })]
    const ltBound = (args: QueryArgs): Date | null => {
      const condition = args.filters.expected_close_at as { $lt?: unknown } | undefined
      return condition?.$lt instanceof Date ? condition.$lt : null
    }
    const isOverdue = (args: QueryArgs) => ltBound(args)?.toISOString().startsWith(today) === true
    const isPrevious = (args: QueryArgs) => ltBound(args)?.toISOString().startsWith(futureFrom) === true
    const isNext = (args: QueryArgs) =>
      args.page.pageSize === 1 && (args.filters.expected_close_at as { $gte?: unknown } | undefined)?.$gte instanceof Date
    const isScope = (args: QueryArgs) => Object.keys(args.filters).length === 0
    const capped = (entity: string, result: Awaited<ReturnType<typeof fakeQuery>>) => ({
      ...result,
      meta: { listCountCapWarning: { entity, cap: 10000 } },
    })

    queryMock.mockImplementation(async (entity: string, args: QueryArgs) => {
      const result = await fakeQuery(entity, args)
      return isPrevious(args) || isNext(args) || isScope(args) ? capped(entity, result) : result
    })
    const sideOnly = await grid(`from=${futureFrom}`)
    expect(sideOnly.countsCapped).toBe(false)
    expect(sideOnly.overdueBefore.countCapped).toBe(false)
    expect(sideOnly.undatedCountCapped).toBe(false)

    queryMock.mockImplementation(async (entity: string, args: QueryArgs) => {
      const result = await fakeQuery(entity, args)
      return isOverdue(args) ? capped(entity, result) : result
    })
    const overdueCapped = await grid(`from=${futureFrom}`)
    expect(overdueCapped.overdueBefore.countCapped).toBe(true)
    expect(overdueCapped.countsCapped).toBe(true)
    expect(overdueCapped.undatedCountCapped).toBe(false)
    expect(overdueCapped.columns.every((column) => column.countCapped === false)).toBe(true)
  })

  it('flags a capped count only on the column whose pass reported it', async () => {
    deals = [makeDeal({ expected_close_at: thisWeek }), makeDeal({ expected_close_at: null })]
    queryMock.mockImplementation(async (entity: string, args: QueryArgs) => {
      const result = await fakeQuery(entity, args)
      const window = args.filters.expected_close_at as { $gte?: unknown } | undefined
      const isThisWeekColumn = window?.$gte instanceof Date && window.$gte.toISOString().startsWith(thisWeek)
      return isThisWeekColumn ? { ...result, meta: { listCountCapWarning: { entity, cap: 10000 } } } : result
    })
    const body = await grid(`from=${lastWeek}`)
    expect(body.countsCapped).toBe(true)
    expect(body.columns.map((column) => column.countCapped)).toEqual([false, true, false, false, false])
    expect(body.undatedCountCapped).toBe(false)
    expect(body.overdueBefore.countCapped).toBe(false)
  })

  it('returns an empty grid without querying when the caller sees no organizations', async () => {
    resolveScopeMock.mockResolvedValue({ tenantId, filterIds: [] })
    deals = [makeDeal({ expected_close_at: thisWeek })]
    const body = await grid(`from=${lastWeek}`)
    expect(body).toMatchObject({ lanes: [], scopeHasDeals: false, countsCapped: false, undatedCount: 0, undatedCountCapped: false })
    expect(body.overdueBefore.countCapped).toBe(false)
    expect(body.columns.every((column) => column.countCapped === false)).toBe(true)
    expect(body.columns.every((column) => column.total === 0)).toBe(true)
    expect(queryMock).not.toHaveBeenCalled()
  })

  it('passes the search filter to the light pass', async () => {
    deals = [makeDeal({ expected_close_at: thisWeek }), makeDeal({ expected_close_at: thisWeek })]
    findMatchingMock.mockResolvedValue([deals[1].id])
    const body = await grid(`from=${lastWeek}&search=acme`)
    expect(body.columns[1].total).toBe(1)
    expect(body.lanes[0].cells[1].items.map((item) => item.id)).toEqual([deals[1].id])
  })

  it('falls back to the restricted stage layout when the pipelines check fails', async () => {
    rbacMock.userHasAllFeatures.mockRejectedValue(new Error('rbac unavailable'))
    deals = [makeDeal({ pipeline_stage_id: stageLate, pipeline_stage: 'Negotiate', expected_close_at: thisWeek })]
    const body = await grid(`from=${lastWeek}&groupBy=stage`)
    expect(body.lanes.map((lane) => lane.key)).toEqual([stageLate])
    expect(body.lanes[0].stage).toEqual({ label: 'Negotiate', pipelineId })
  })

  it('never sorts the light pass on an encrypted field', async () => {
    deals = [makeDeal({ expected_close_at: thisWeek })]
    await grid(`from=${lastWeek}`)
    for (const [, args] of queryMock.mock.calls as Array<[string, QueryArgs]>) {
      for (const sort of args.sort ?? []) expect(['expected_close_at', 'id']).toContain(sort.field)
    }
  })

  it('passes the multi-organization scope through to every query', async () => {
    resolveScopeMock.mockResolvedValue({ tenantId, filterIds: [organizationId, secondOrgId] })
    deals = [
      makeDeal({ expected_close_at: thisWeek }),
      makeDeal({ expected_close_at: thisWeek, organization_id: 'ffffffff-ffff-4fff-8fff-ffffffffffff' }),
    ]
    const body = await grid(`from=${lastWeek}`)
    expect(body.columns[1].total).toBe(1)
    for (const [, args] of queryMock.mock.calls as Array<[string, QueryArgs]>) {
      expect(args.organizationIds).toEqual([organizationId, secondOrgId])
    }
  })

  it('reports overdue, undated and adjacent side data', async () => {
    const twoWeeksAhead = addDays(nextWeek, 49)
    deals = [
      makeDeal({ expected_close_at: addDays(lastWeek, -10) }),
      makeDeal({ expected_close_at: addDays(lastWeek, -3) }),
      makeDeal({ status: 'win', expected_close_at: addDays(lastWeek, -1) }),
      makeDeal({ expected_close_at: null }),
      makeDeal({ status: 'lost', expected_close_at: null }),
      makeDeal({ expected_close_at: twoWeeksAhead }),
    ]
    const body = await grid(`from=${lastWeek}`)
    expect(body.overdueBefore).toEqual({
      count: 2,
      latestExpectedCloseAt: addDays(lastWeek, -3),
      before: lastWeek,
      countCapped: false,
    })
    expect(body.undatedCountCapped).toBe(false)
    expect(body.undatedCount).toBe(1)
    expect(body.adjacent).toEqual({ previous: addDays(lastWeek, -3), next: twoWeeksAhead })
  })

  it('counts overdue deals before today when the window starts in the future', async () => {
    const futureWeek = addDays(thisWeek, 28)
    deals = [
      makeDeal({ expected_close_at: addDays(lastWeek, -3) }),
      makeDeal({ expected_close_at: addDays(futureWeek, -1) }),
    ]
    const body = await grid(`from=${futureWeek}`)
    expect(body.overdueBefore).toMatchObject({ count: 1, before: toUtcDateKey(new Date()) })
  })

  it('scopes deal links by tenant and organization', async () => {
    deals = [makeDeal({ expected_close_at: thisWeek })]
    await grid(`from=${lastWeek}`)
    const linkCall = findWithDecryptionMock.mock.calls.find(([, entity]) => entity === CustomerDealCompanyLink)
    expect(linkCall?.[2]).toMatchObject({ deal: { tenantId: expect.any(String), id: { $in: expect.any(Array) } } })
  })

  it('tells first run apart from filtered or closed-only organizations', async () => {
    expect((await grid(`from=${lastWeek}`)).scopeHasDeals).toBe(false)
    deals = [makeDeal({ status: 'win', expected_close_at: thisWeek })]
    expect((await grid(`from=${lastWeek}`)).scopeHasDeals).toBe(true)
    deals = [makeDeal({ expected_close_at: null })]
    expect((await grid(`from=${lastWeek}`)).scopeHasDeals).toBe(true)
    deals = [makeDeal({ owner_user_id: ownerB, expected_close_at: thisWeek })]
    const filtered = await grid(`from=${lastWeek}&ownerUserId=${ownerIdle}`)
    expect(filtered.scopeHasDeals).toBe(true)
    expect(filtered.columns.every((column) => column.total === 0)).toBe(true)
  })

  describe('amounts', () => {
    it('sums open and weighted values per column and per lane across mixed currencies', async () => {
      deals = [
        makeDeal({ expected_close_at: addDays(thisWeek, 1), value_amount: '1000.00', probability: 50 }),
        makeDeal({ expected_close_at: addDays(thisWeek, 2), value_amount: '250.50', value_currency: 'USD', probability: 10 }),
        makeDeal({ owner_user_id: ownerB, expected_close_at: addDays(thisWeek, 3), value_amount: '400.00', probability: 25 }),
        makeDeal({ expected_close_at: addDays(nextWeek, 1), value_amount: null }),
        makeDeal({ expected_close_at: addDays(nextWeek, 2), value_amount: '100.00', value_currency: null, probability: null }),
      ]
      const body = await grid(`from=${lastWeek}`)
      expect(body.amountsCapped).toBe(false)
      expect(body.columns[0].amounts).toEqual([])
      expect(body.columns[1].amounts).toEqual([
        { currency: 'EUR', open: 1400, weighted: 600, won: 0 },
        { currency: 'USD', open: 250.5, weighted: 25.05, won: 0 },
      ])
      expect(body.columns[2].amounts).toEqual([{ currency: '', open: 100, weighted: 0, won: 0 }])
      expect(body.lanes.find((lane) => lane.key === ownerA)?.amounts).toEqual([
        { currency: 'EUR', open: 1000, weighted: 500, won: 0 },
        { currency: 'USD', open: 250.5, weighted: 25.05, won: 0 },
        { currency: '', open: 100, weighted: 0, won: 0 },
      ])
      expect(body.lanes.find((lane) => lane.key === ownerB)?.amounts).toEqual([
        { currency: 'EUR', open: 400, weighted: 100, won: 0 },
      ])
    })

    it('adds won totals only when closed deals are part of the filtered set', async () => {
      deals = [
        makeDeal({ expected_close_at: addDays(thisWeek, 1), value_amount: '300.00', probability: 100 }),
        makeDeal({ status: 'win', expected_close_at: addDays(thisWeek, 2), value_amount: '700.00' }),
        makeDeal({ status: 'lost', expected_close_at: addDays(thisWeek, 2), value_amount: '900.00' }),
      ]
      const hidden = await grid(`from=${lastWeek}`)
      expect(hidden.columns[1].amounts).toEqual([{ currency: 'EUR', open: 300, weighted: 300, won: 0 }])
      const all = await grid(`from=${lastWeek}&excludeClosed=false`)
      expect(all.columns[1].amounts).toEqual([{ currency: 'EUR', open: 300, weighted: 300, won: 700 }])
      const wonOnly = await grid(`from=${lastWeek}&status=win`)
      expect(wonOnly.columns[1].amounts).toEqual([{ currency: 'EUR', open: 0, weighted: 0, won: 700 }])
    })

    it('rounds currency amounts after aggregating the stored decimals', async () => {
      deals = [
        makeDeal({ expected_close_at: thisWeek, value_amount: '0.004', value_currency: 'KWD', probability: 75 }),
        makeDeal({ expected_close_at: thisWeek, value_amount: '0.004', value_currency: 'KWD', probability: 75 }),
        makeDeal({ expected_close_at: thisWeek, value_amount: '1.005', value_currency: 'KWD', status: 'win' }),
      ]
      const body = await grid(`from=${lastWeek}&excludeClosed=false`)
      const amounts = [{ currency: 'KWD', open: 0.01, weighted: 0.01, won: 1.01 }]
      expect(body.columns[1].amounts).toEqual(amounts)
      expect(body.lanes[0].amounts).toEqual(amounts)
    })

    it('keeps amounts exact past the column cap, including deals of lanes beyond the cap', async () => {
      deals = Array.from({ length: TIMELINE_COLUMN_CAP + 5 }, (_, index) =>
        makeDeal({
          owner_user_id: index < TIMELINE_COLUMN_CAP ? ownerA : ownerB,
          expected_close_at: addDays(thisWeek, index < TIMELINE_COLUMN_CAP ? 1 : 6),
          value_amount: '10.00',
          probability: 100,
        }),
      )
      const body = await grid(`from=${lastWeek}`)
      expect(body.columns[1]).toMatchObject({ truncated: true, total: TIMELINE_COLUMN_CAP + 5 })
      expect(body.columns[1].amounts).toEqual([
        { currency: 'EUR', open: (TIMELINE_COLUMN_CAP + 5) * 10, weighted: (TIMELINE_COLUMN_CAP + 5) * 10, won: 0 },
      ])
      expect(body.lanes.find((lane) => lane.key === ownerA)?.amounts[0].open).toBe(TIMELINE_COLUMN_CAP * 10)
      expect(body.amountsCapped).toBe(false)
      const scanCalls = queryMock.mock.calls.filter(([, args]) => (args as QueryArgs).page.pageSize === 1000)
      expect(scanCalls).toHaveLength(1)
    })

    it('flags amounts as capped when a column exceeds the amount scan cap', async () => {
      deals = Array.from({ length: TIMELINE_AMOUNTS_COLUMN_ROW_CAP + 1 }, () =>
        makeDeal({ expected_close_at: addDays(thisWeek, 1), value_amount: '1.00' }),
      )
      const body = await grid(`from=${lastWeek}`)
      expect(body.amountsCapped).toBe(true)
      expect(body.columns[1].amounts[0].open).toBe(TIMELINE_AMOUNTS_COLUMN_ROW_CAP)
    })

    it.each([
      { countCap: TIMELINE_AMOUNTS_COLUMN_ROW_CAP, size: TIMELINE_AMOUNTS_COLUMN_ROW_CAP + 1, partial: true },
      { countCap: 100, size: TIMELINE_AMOUNTS_COLUMN_ROW_CAP, partial: false },
      { countCap: 100, size: TIMELINE_COLUMN_CAP + 1, partial: false },
      { countCap: 100, size: TIMELINE_COLUMN_CAP, partial: false },
    ])('keeps amount completeness separate from a list count capped at $countCap with $size rows', async ({ countCap, size, partial }) => {
      deals = Array.from({ length: size }, () =>
        makeDeal({ expected_close_at: thisWeek, value_amount: '1.00' }),
      )
      queryMock.mockImplementation(async (entity: string, args: QueryArgs) => {
        const result = await fakeQuery(entity, args)
        return result.total > countCap
          ? { ...result, total: countCap, meta: { listCountCapWarning: { entity, cap: countCap } } }
          : result
      })
      const body = await grid(`from=${lastWeek}`)
      expect(body.columns[1]).toMatchObject({ countCapped: true, truncated: size > TIMELINE_COLUMN_CAP })
      expect(body.amountsCapped).toBe(partial)
      expect(body.columns[1].amounts[0].open).toBe(Math.min(size, TIMELINE_AMOUNTS_COLUMN_ROW_CAP))
    })

    it('returns empty amounts for an empty organization scope', async () => {
      resolveScopeMock.mockResolvedValue({ tenantId, filterIds: [] })
      const body = await grid(`from=${lastWeek}`)
      expect(body.amountsCapped).toBe(false)
      expect(body.columns.every((column) => column.amounts.length === 0)).toBe(true)
    })
  })

  describe('open activity counts', () => {
    it('returns null when no activity client is available', async () => {
      deals = [makeDeal({ expected_close_at: addDays(thisWeek, 1) })]
      const body = await grid(`from=${lastWeek}`)
      expect(body.lanes[0].cells[1].items[0].openActivityCount).toBeNull()
      expect(fetchOpenActivityCountsMock).not.toHaveBeenCalled()
    })

    it('counts open activities for every loaded card in one scoped call', async () => {
      em.getKysely = jest.fn(() => ({}))
      deals = [
        makeDeal({ expected_close_at: addDays(thisWeek, 1) }),
        makeDeal({ expected_close_at: addDays(thisWeek, 2) }),
      ]
      fetchOpenActivityCountsMock.mockResolvedValue(new Map([[deals[0].id, 3]]))
      const body = await grid(`from=${lastWeek}`)
      const items = body.lanes[0].cells[1].items
      expect(items.map((item) => item.openActivityCount)).toEqual([3, 0])
      expect(fetchOpenActivityCountsMock).toHaveBeenCalledTimes(1)
      expect(fetchOpenActivityCountsMock).toHaveBeenCalledWith(
        expect.anything(),
        expect.arrayContaining([deals[0].id, deals[1].id]),
        { tenantId, organizationIds: [organizationId] },
      )
    })

    it('degrades to null when the count query fails', async () => {
      em.getKysely = jest.fn(() => ({}))
      deals = [makeDeal({ expected_close_at: addDays(thisWeek, 1) })]
      fetchOpenActivityCountsMock.mockRejectedValue(new Error('db down'))
      const body = await grid(`from=${lastWeek}`)
      expect(body.lanes[0].cells[1].items[0].openActivityCount).toBeNull()
    })

    it('counts open activities in cell mode too', async () => {
      em.getKysely = jest.fn(() => ({}))
      deals = [makeDeal({ expected_close_at: addDays(thisWeek, 1) })]
      fetchOpenActivityCountsMock.mockResolvedValue(new Map([[deals[0].id, 1]]))
      const result = await callTimeline(`from=${lastWeek}&cellLane=${ownerA}&cellColumn=1`)
      expect(result.status).toBe(200)
      const body = result.body as unknown as DealTimelineCellResponse
      expect(body.items[0].openActivityCount).toBe(1)
    })
  })

  describe('cell mode', () => {
    it('pages one owner cell with the window bounds', async () => {
      deals = [
        makeDeal({ expected_close_at: addDays(thisWeek, 2) }),
        makeDeal({ expected_close_at: addDays(thisWeek, 1) }),
        makeDeal({ expected_close_at: addDays(thisWeek, 3) }),
        makeDeal({ expected_close_at: nextWeek }),
        makeDeal({ owner_user_id: ownerB, expected_close_at: thisWeek }),
      ]
      const first = (await callTimeline(`from=${lastWeek}&cellLane=${ownerA}&cellColumn=1&pageSize=2`)).body as unknown as DealTimelineCellResponse
      expect(first).toMatchObject({ lane: ownerA, column: 1, total: 3, page: 1, pageSize: 2, totalPages: 2 })
      expect(first.items.map((item) => item.id)).toEqual([deals[1].id, deals[0].id])
      const second = (await callTimeline(`from=${lastWeek}&cellLane=${ownerA}&cellColumn=1&pageSize=2&page=2`)).body as unknown as DealTimelineCellResponse
      expect(second.items.map((item) => item.id)).toEqual([deals[2].id])
    })

    it('supports the unassigned, stage and no-stage lanes', async () => {
      deals = [
        makeDeal({ owner_user_id: null, expected_close_at: thisWeek }),
        makeDeal({ expected_close_at: thisWeek }),
        makeDeal({ pipeline_stage_id: null, expected_close_at: thisWeek }),
        makeDeal({ pipeline_id: otherPipelineId, pipeline_stage_id: null, expected_close_at: thisWeek }),
      ]
      const unassigned = (await callTimeline(`from=${lastWeek}&cellLane=__unassigned&cellColumn=1`)).body as unknown as DealTimelineCellResponse
      expect(unassigned.items.map((item) => item.id)).toEqual([deals[0].id])
      const stage = (await callTimeline(`from=${lastWeek}&groupBy=stage&cellLane=${stageEarly}&cellColumn=1`)).body as unknown as DealTimelineCellResponse
      expect(stage.total).toBe(2)
      const noStage = (await callTimeline(`from=${lastWeek}&groupBy=stage&cellLane=__nostage:${pipelineId}&cellColumn=1`)).body as unknown as DealTimelineCellResponse
      expect(noStage.items.map((item) => item.id)).toEqual([deals[2].id])
    })

    it('intersects the lane with a selected owner filter', async () => {
      deals = [
        makeDeal({ expected_close_at: thisWeek }),
        makeDeal({ owner_user_id: ownerB, expected_close_at: thisWeek }),
      ]
      const own = (await callTimeline(`from=${lastWeek}&ownerUserId=${ownerA}&cellLane=${ownerA}&cellColumn=1`)).body as unknown as DealTimelineCellResponse
      expect(own.items.map((item) => item.id)).toEqual([deals[0].id])
      const other = (await callTimeline(`from=${lastWeek}&ownerUserId=${ownerA}&cellLane=${ownerB}&cellColumn=1`)).body as unknown as DealTimelineCellResponse
      expect(other).toMatchObject({ total: 0, items: [] })
    })

    it('applies the search filter and reports capped counts', async () => {
      deals = [makeDeal({ expected_close_at: thisWeek }), makeDeal({ expected_close_at: thisWeek })]
      findMatchingMock.mockResolvedValue([deals[0].id])
      queryMock.mockImplementation(async (entity: string, args: QueryArgs) => ({
        ...(await fakeQuery(entity, args)),
        meta: { listCountCapWarning: { entity, cap: 10000 } },
      }))
      const cell = (await callTimeline(`from=${lastWeek}&search=acme&cellLane=${ownerA}&cellColumn=1`)).body as unknown as DealTimelineCellResponse
      expect(cell.items.map((item) => item.id)).toEqual([deals[0].id])
      expect(cell.countsCapped).toBe(true)
    })

    it('returns an empty page when the caller sees no organizations', async () => {
      resolveScopeMock.mockResolvedValue({ tenantId, filterIds: [] })
      deals = [makeDeal({ expected_close_at: thisWeek })]
      const cell = (await callTimeline(`from=${lastWeek}&cellLane=${ownerA}&cellColumn=1`)).body as unknown as DealTimelineCellResponse
      expect(cell).toMatchObject({ total: 0, items: [], totalPages: 0, countsCapped: false })
      expect(queryMock).not.toHaveBeenCalled()
    })
  })

  describe('validation', () => {
    it.each([
      'bucket=day',
      'columns=9',
      'from=2026-13-01',
      'perCell=0',
      `cellLane=${ownerA}`,
      'cellColumn=1',
      'cellLane=not-a-uuid&cellColumn=0',
      `cellLane=${ownerA}&cellColumn=8`,
      'pageSize=101&cellLane=__unassigned&cellColumn=0',
      'cellLane=__unassigned&cellColumn=',
    ])('rejects %s with 400', async (query) => {
      expect((await callTimeline(query)).status).toBe(400)
    })

    it('never forwards the contradiction-prone deals-list params to the filter builder', () => {
      const excluded = ['hasExpectedCloseAt', 'isOverdue', 'expectedCloseAtFrom', 'expectedCloseAtTo', 'needsAttention', 'filter']
      for (const key of excluded) expect(Object.keys(TIMELINE_FILTER_QUERY_FIELDS)).not.toContain(key)
      expect(
        pickTimelineFilterQuery({
          search: 'acme',
          status: ['open'],
          hasExpectedCloseAt: false,
          isOverdue: true,
          expectedCloseAtFrom: '2020-01-01',
          expectedCloseAtTo: '2020-01-02',
          needsAttention: true,
        }),
      ).toEqual({ search: 'acme', status: ['open'] })
    })

    it('ignores close-date, overdue and attention params instead of applying or rejecting them', async () => {
      deals = [makeDeal({ expected_close_at: addDays(thisWeek, 1) })]
      const baseline = await grid('')
      const withIgnored = await grid(
        'hasExpectedCloseAt=false&isOverdue=true&expectedCloseAtFrom=2020-01-01&expectedCloseAtTo=2020-01-02&needsAttention=true',
      )
      expect(withIgnored.columns.map((column) => column.total)).toEqual(baseline.columns.map((column) => column.total))
      expect(withIgnored.columns.reduce((sum, column) => sum + column.total, 0)).toBe(1)
    })

    it('returns 401 without a tenant', async () => {
      expect((await callTimeline('', null)).status).toBe(401)
      expect(getAuthMock).not.toHaveBeenCalled()
      expect(queryMock).not.toHaveBeenCalled()
    })
  })
})
