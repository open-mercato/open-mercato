/**
 * Step 3.9 — `customers.list_deals` / `customers.get_deal` unit tests.
 *
 * Phase 3a of `2026-04-27-ai-tools-api-backed-dry-refactor`: the list tool
 * delegates to the in-process API operation runner over
 * `GET /api/customers/deals`.
 */
const findWithDecryptionMock = jest.fn()
const findOneWithDecryptionMock = jest.fn()
const loadCustomFieldValuesMock = jest.fn()
const runMock = jest.fn()
const createRunnerMock = jest.fn((..._args: unknown[]) => ({ run: runMock }))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => findWithDecryptionMock(...args),
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryptionMock(...args),
}))

jest.mock('@open-mercato/shared/lib/crud/custom-fields', () => ({
  loadCustomFieldValues: (...args: unknown[]) => loadCustomFieldValuesMock(...args),
}))

jest.mock(
  '@open-mercato/shared/lib/ai/api-operation-runner',
  () => {
    const actual = jest.requireActual(
      '@open-mercato/shared/lib/ai/api-operation-runner',
    )
    return {
      ...actual,
      createAiApiOperationRunner: (...args: unknown[]) => createRunnerMock(...args),
    }
  },
)

import { z } from 'zod'
import './scope-fixture'
import dealsAiTools from '../../ai-tools/deals-pack'
import type { CustomersToolContext } from '../../ai-tools/types'
import { knownFeatureIds, makeCtx } from './shared'

function findTool(name: string) {
  const tool = dealsAiTools.find((entry) => entry.name === name)
  if (!tool) throw new Error(`tool ${name} missing`)
  return tool
}

describe('customers.list_deals', () => {
  const tool = findTool('customers.list_deals')

  beforeEach(() => {
    findWithDecryptionMock.mockReset()
    runMock.mockReset()
    createRunnerMock.mockClear()
  })

  it('declares existing RBAC features and has no isMutation flag', () => {
    expect(tool.requiredFeatures).toContain('customers.deals.view')
    for (const feature of tool.requiredFeatures!) expect(knownFeatureIds.has(feature)).toBe(true)
    expect(tool.isMutation).toBeFalsy()
  })

  it('rejects limit > 100', () => {
    expect(tool.inputSchema.safeParse({ limit: 101 }).success).toBe(false)
    expect(tool.inputSchema.safeParse({ limit: 100 }).success).toBe(true)
  })

  it('describes and validates the exact stored token accepted by the dealType filter', () => {
    const schema = z.toJSONSchema(tool.inputSchema)
    expect(schema.properties?.dealType).toMatchObject({
      description: expect.stringMatching(/exact, case-sensitive stored deal-type token.*configured value.*list_deals.*get_deal/i),
    })
    expect(tool.inputSchema.parse({ dealType: ' UpSell ' })).toMatchObject({ dealType: 'UpSell' })
    expect(tool.inputSchema.safeParse({ dealType: ' ' }).success).toBe(false)
    expect(tool.inputSchema.safeParse({ dealType: 'a'.repeat(150) }).success).toBe(true)
    expect(tool.inputSchema.safeParse({ dealType: 'a'.repeat(151) }).success).toBe(false)
    expect(tool.inputSchema.safeParse({ dealType: ['a', 'b'] }).success).toBe(false)
  })

  it('delegates to the API runner with default page/pageSize and maps the response', async () => {
    runMock.mockResolvedValue({
      success: true,
      statusCode: 200,
      data: {
        items: [
          {
            id: 'd1',
            title: 'Deal A',
            status: 'open',
            pipeline_stage_id: 'stage-1',
            value_amount: '1000',
            value_currency: 'USD',
            tenant_id: 'tenant-1',
            organization_id: 'org-1',
            created_at: '2024-01-01T00:00:00.000Z',
          },
        ],
        total: 1,
      },
    })
    const ctx = makeCtx()
    const result = (await tool.handler({}, ctx as any)) as Record<string, unknown>
    const items = result.items as Array<Record<string, unknown>>
    expect(items.map((entry) => entry.id)).toEqual(['d1'])
    expect(items[0].title).toBe('Deal A')
    expect(items[0].pipelineStageId).toBe('stage-1')
    expect(items[0].valueAmount).toBe('1000')
    expect(items[0].valueCurrency).toBe('USD')
    expect(items[0].dealType).toBeNull()

    expect(runMock).toHaveBeenCalledTimes(1)
    const operation = runMock.mock.calls[0][0]
    expect(operation.method).toBe('GET')
    expect(operation.path).toBe('/customers/deals')
    expect(operation.query).toMatchObject({ page: 1, pageSize: 50 })
  })

  it('forwards a token containing a comma as one scalar and maps deal_type to dealType', async () => {
    const dealType = 'New, Business'
    runMock.mockResolvedValue({
      success: true,
      data: { items: [{ id: 'd1', deal_type: dealType }], total: 1 },
    })
    const result = await tool.handler({ dealType }, makeCtx() as unknown as CustomersToolContext)
    expect(runMock.mock.calls[0][0].query).toEqual({ page: 1, pageSize: 50, dealType })
    expect(result).toMatchObject({ items: [{ dealType }] })
  })

  it('translates personId/companyId/pipelineStageId/status filters to API query params', async () => {
    runMock.mockResolvedValue({ success: true, statusCode: 200, data: { items: [], total: 0 } })
    const ctx = makeCtx()
    await tool.handler(
      {
        q: '  expansion  ',
        limit: 20,
        offset: 40,
        personId: '11111111-1111-4111-8111-111111111111',
        companyId: '22222222-2222-4222-8222-222222222222',
        pipelineStageId: '33333333-3333-4333-8333-333333333333',
        status: 'open',
      },
      ctx as any,
    )
    const operation = runMock.mock.calls[0][0]
    expect(operation.query.search).toBe('expansion')
    expect(operation.query.pageSize).toBe(20)
    // offset 40 with limit 20 → page 3
    expect(operation.query.page).toBe(3)
    expect(operation.query.personId).toBe('11111111-1111-4111-8111-111111111111')
    expect(operation.query.companyId).toBe('22222222-2222-4222-8222-222222222222')
    expect(operation.query.pipelineStageId).toBe('33333333-3333-4333-8333-333333333333')
    expect(operation.query.status).toBe('open')
  })

  it('slices across adjacent pages while preserving the selection, filters and capped count', async () => {
    const dealIds = [
      '11111111-1111-4111-8111-111111111111',
      '22222222-2222-4222-8222-222222222222',
      '33333333-3333-4333-8333-333333333333',
    ]
    const [a, b, c] = dealIds.map((id) => ({ id }))
    runMock
      .mockResolvedValueOnce({ success: true, data: { items: [a, b], total: 2, totalIsCapped: true } })
      .mockResolvedValueOnce({ success: true, data: { items: [c], total: 2, totalIsCapped: true } })
    const result = await tool.handler(
      { dealIds, status: 'open', q: ' East ', limit: 2, offset: 1 },
      makeCtx() as unknown as CustomersToolContext,
    )
    expect(result).toMatchObject({ items: [b, c], total: 2, totalIsCapped: true, limit: 2, offset: 1 })
    expect(runMock.mock.calls.map(([request]) => request.query)).toEqual([1, 2].map((page) => ({
      ids: dealIds.join(','), status: 'open', search: 'East', pageSize: 2, page,
    })))
  })

  it('rejects a partial window if the second page is refused', async () => {
    runMock
      .mockResolvedValueOnce({ success: true, data: { items: [{ id: 'a' }, { id: 'b' }], total: 3 } })
      .mockResolvedValueOnce({ success: false, error: 'second page refused' })
    await expect(tool.handler({ limit: 2, offset: 1 }, makeCtx() as unknown as CustomersToolContext))
      .rejects.toThrow('second page refused')
  })

  it('throws when tenant context is missing', async () => {
    const ctx = makeCtx({ tenantId: null })
    await expect(tool.handler({}, ctx as any)).rejects.toThrow(/Tenant context is required/)
  })

  it('bubbles a clean Error when the runner reports failure', async () => {
    runMock.mockResolvedValue({ success: false, statusCode: 403, error: 'forbidden by route policy' })
    const ctx = makeCtx()
    await expect(tool.handler({}, ctx as any)).rejects.toThrow('forbidden by route policy')
  })
})

describe('customers.get_deal', () => {
  const tool = findTool('customers.get_deal')

  beforeEach(() => {
    findOneWithDecryptionMock.mockReset()
    loadCustomFieldValuesMock.mockReset()
    runMock.mockReset()
    createRunnerMock.mockClear()
  })

  const dealId = '35dc2d65-6b3f-4846-a37f-a5ca7b89037c'

  it('declares same name/schema/requiredFeatures and is not a mutation', () => {
    expect(tool.name).toBe('customers.get_deal')
    expect(tool.requiredFeatures).toEqual(['customers.deals.view'])
    expect(tool.isMutation).toBeFalsy()
    expect(tool.inputSchema.safeParse({ dealId }).success).toBe(true)
    expect(tool.inputSchema.safeParse({ dealId: 'not-a-uuid' }).success).toBe(false)
  })

  it('returns { found: false } on 404 (and only one runner call without related)', async () => {
    runMock.mockResolvedValueOnce({ success: false, statusCode: 404, error: 'Deal not found' })
    const ctx = makeCtx()
    const result = (await tool.handler({ dealId }, ctx as any)) as Record<string, unknown>
    expect(result.found).toBe(false)
    expect(runMock).toHaveBeenCalledTimes(1)
    const operation = runMock.mock.calls[0][0]
    expect(operation.method).toBe('GET')
    expect(operation.path).toBe(`/customers/deals/${dealId}`)
    expect(operation.query).toBeUndefined()
  })

  it('returns { found: false } on 403', async () => {
    runMock.mockResolvedValueOnce({ success: false, statusCode: 403, error: 'Access denied' })
    const ctx = makeCtx()
    const result = (await tool.handler({ dealId }, ctx as any)) as Record<string, unknown>
    expect(result.found).toBe(false)
  })

  it('bubbles a clean Error for non-404/403 runner failures', async () => {
    runMock.mockResolvedValueOnce({ success: false, statusCode: 500, error: 'boom' })
    const ctx = makeCtx()
    await expect(tool.handler({ dealId }, ctx as any)).rejects.toThrow('boom')
  })

  it('maps a populated deal payload (no includeRelated) into the AI shape with a single API call', async () => {
    runMock.mockResolvedValueOnce({
      success: true,
      statusCode: 200,
      data: {
        deal: {
          id: dealId,
          title: 'Big deal',
          description: null,
          dealType: 'Renewal',
          status: 'open',
          pipelineId: null,
          pipelineStageId: 'stage-1',
          valueAmount: '1000',
          valueCurrency: 'USD',
          probability: 0.5,
          ownerUserId: null,
          expectedCloseAt: null,
          source: null,
          organizationId: 'org-1',
          tenantId: 'tenant-1',
          createdAt: '2024-01-01T00:00:00.000Z',
          updatedAt: '2024-01-02T00:00:00.000Z',
        },
        people: [],
        companies: [],
        customFields: { lane: 'enterprise' },
      },
    })
    const ctx = makeCtx()
    const result = (await tool.handler({ dealId }, ctx as any)) as Record<string, unknown>
    expect(result.found).toBe(true)
    expect(runMock).toHaveBeenCalledTimes(1)
    const deal = result.deal as Record<string, unknown>
    expect(deal.title).toBe('Big deal')
    expect(deal.dealType).toBe('Renewal')
    expect(deal.pipelineStageId).toBe('stage-1')
    expect(deal.valueAmount).toBe('1000')
    expect(result.customFields).toEqual({ lane: 'enterprise' })
    expect(result.related).toBeNull()
  })

  it('keeps links visible and marks activity data unavailable without the activity grant', async () => {
    const dealId = '35dc2d65-6b3f-4846-a37f-a5ca7b89037c'
    runMock.mockResolvedValueOnce({ success: true, data: { deal: { id: dealId }, people: [{ id: 'p1', label: 'Lee' }] } })
    const ctx = makeCtx({ userFeatures: ['customers.deals.view'] })
    const result = await tool.handler({ dealId, includeRelated: true }, ctx as unknown as CustomersToolContext)
    expect(result).toMatchObject({ related: {
      activitiesAvailable: false, notesAvailable: false, activities: [], notes: [], people: [{ id: 'p1' }],
    } })
    expect(runMock).toHaveBeenCalledTimes(1)
  })

  it('includeRelated: true performs deal + activities + comments calls and merges peoples from the detail payload', async () => {
    runMock.mockResolvedValueOnce({
      success: true,
      statusCode: 200,
      data: {
        deal: {
          id: dealId,
          title: 'Big deal',
          status: 'open',
          tenantId: 'tenant-1',
          organizationId: 'org-1',
          createdAt: '2024-01-01T00:00:00.000Z',
          updatedAt: '2024-01-02T00:00:00.000Z',
        },
        people: [
          { id: 'p-1', label: 'Alice', subtitle: 'alice@example.com', kind: 'person' },
        ],
        companies: [{ id: 'c-1', label: 'Acme', subtitle: null, kind: 'company' }],
        customFields: {},
      },
    })
    runMock.mockResolvedValueOnce({
      success: true,
      statusCode: 200,
      data: {
        items: [
          {
            id: 'act-1',
            activityType: 'call',
            subject: 'Hello',
            body: null,
            occurredAt: '2024-01-03T00:00:00.000Z',
            createdAt: '2024-01-03T00:00:00.000Z',
          },
        ],
        total: 1,
      },
    })
    runMock.mockResolvedValueOnce({
      success: true,
      statusCode: 200,
      data: {
        items: [
          {
            id: 'note-1',
            body: 'note',
            author_user_id: 'u1',
            created_at: '2024-01-03T00:00:00.000Z',
          },
        ],
        total: 1,
      },
    })
    const ctx = makeCtx({ userFeatures: ['customers.deals.view', 'customers.activities.view'] })
    const result = (await tool.handler(
      { dealId, includeRelated: true },
      ctx as any,
    )) as Record<string, unknown>
    expect(result.found).toBe(true)
    expect(runMock).toHaveBeenCalledTimes(3)
    expect(result.deal).toMatchObject({ dealType: null })
    const detailOp = runMock.mock.calls[0][0]
    expect(detailOp.path).toBe(`/customers/deals/${dealId}`)
    const activitiesOp = runMock.mock.calls[1][0]
    expect(activitiesOp.path).toBe('/customers/activities')
    expect(activitiesOp.query.dealId).toBe(dealId)
    const commentsOp = runMock.mock.calls[2][0]
    expect(commentsOp.path).toBe('/customers/comments')
    expect(commentsOp.query.dealId).toBe(dealId)
    const related = result.related as Record<string, unknown>
    expect((related.activities as any[])[0].activityType).toBe('call')
    expect((related.notes as any[])[0]).toMatchObject({
      id: 'note-1',
      body: 'note',
      authorUserId: 'u1',
    })
    expect((related.people as any[])[0]).toMatchObject({
      id: 'p-1',
      displayName: 'Alice',
      primaryEmail: 'alice@example.com',
    })
    expect((related.companies as any[])[0]).toMatchObject({ id: 'c-1', displayName: 'Acme' })
  })

  it('rejects calls without a tenant context', async () => {
    const ctx = makeCtx({ tenantId: null })
    await expect(tool.handler({ dealId }, ctx as any)).rejects.toThrow(
      /Tenant context is required/,
    )
  })
})

it('customers.update_deal_stage only writes the requested stage change on a typed deal', async () => {
  const tool = findTool('customers.update_deal_stage')
  const dealId = '35dc2d65-6b3f-4846-a37f-a5ca7b89037c'
  const ctx = makeCtx()
  findOneWithDecryptionMock.mockResolvedValue({
    id: dealId,
    tenantId: ctx.tenantId,
    organizationId: ctx.organizationId,
    dealType: 'Renewal',
  })
  runMock.mockReset().mockResolvedValue({ success: true })
  await tool.handler({ dealId, toStage: 'open', dealType: 'upsell' }, ctx as unknown as CustomersToolContext)
  expect(runMock.mock.calls[0][0].body).toEqual({
    id: dealId,
    tenantId: ctx.tenantId,
    organizationId: ctx.organizationId,
    status: 'open',
  })
})
