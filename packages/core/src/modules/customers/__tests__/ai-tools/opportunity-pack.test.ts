const findOne = jest.fn()
const findMany = jest.fn()
const run = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => findMany(...args),
  findOneWithDecryption: (...args: unknown[]) => findOne(...args),
}))
jest.mock('@open-mercato/shared/lib/ai/api-operation-runner', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/ai/api-operation-runner'),
  createAiApiOperationRunner: () => ({ run }),
}))

import './scope-fixture'
import { z } from 'zod'
import { createRecordAccessFixture } from '@open-mercato/shared/lib/access/__fixtures__/recordAccessFixture'
import { deserializeTree } from '@open-mercato/shared/lib/query/advanced-filter'
import tools from '../../ai-tools/opportunity-pack'
import type { CustomersToolContext } from '../../ai-tools/types'
import { CustomerDeal, CustomerPipeline, CustomerPipelineStage } from '../../data/entities'
import { makeCtx } from './shared'

const dealId = 'c0dd37ae-4665-4295-a33a-f62ac9924f10'
const personId = 'c0dd37ae-4665-4295-a33a-f62ac9924f11'
const companyId = 'c0dd37ae-4665-4295-a33a-f62ac9924f12'
const ownerUserId = 'c0dd37ae-4665-4295-a33a-f62ac9924f13'
const pipelineId = 'c0dd37ae-4665-4295-a33a-f62ac9924f14'
const pipelineStageId = 'c0dd37ae-4665-4295-a33a-f62ac9924f15'
const lineId = 'c0dd37ae-4665-4295-a33a-f62ac9924f16'
const approvedPendingActionId = 'c0dd37ae-4665-4295-a33a-f62ac9924f17'
const updatedAt = '2026-03-14T12:00:00.000Z'
const lineUpdatedAt = '2026-03-14T11:00:00.000Z'
const expectedCloseAt = '2026-06-30T12:00:00+02:00'
const scope = { tenantId: 'tenant-1', organizationId: 'org-1' }
const deal = { id: dealId, ...scope, status: 'open', pipelineId, ownerUserId, updatedAt }
const stage = { id: pipelineStageId, pipelineId, label: 'Discovery' }
const success = (data: unknown) => ({ success: true, statusCode: 200, data })

function tool(name: string) {
  const match = tools.find((entry) => entry.name === 'customers.' + name)
  if (!match) throw new Error('Missing tool ' + name)
  return match
}

function context(overrides: Partial<CustomersToolContext> = {}): CustomersToolContext {
  const ctx = makeCtx({ userFeatures: ['customers.*', 'sales.reopen', 'dictionaries.view'] })
  ctx.container.resolve.mockImplementation((name: string) => {
    if (name === 'em') return ctx.em
    if (name === 'currencyPrecisionService') return {
      getCurrency: async () => ({ code: 'USD', decimalPlaces: 2, symbol: '$' }),
    }
    return undefined
  })
  return { ...ctx, ...overrides } as unknown as CustomersToolContext
}

beforeEach(() => {
  findOne.mockReset()
  findMany.mockReset()
  run.mockReset()
})

it.each(tools)('exposes an object input for $name', ({ inputSchema }) => {
  expect(z.toJSONSchema(inputSchema, { io: 'input' }).type).toBe('object')
})

describe('deal creation and partial updates', () => {
  const create = tool('create_deal')
  const update = tool('update_deal')
  const input = {
    title: 'Field equipment', source: 'Trade show', personIds: [personId], companyIds: [companyId],
    primaryPersonEntityId: personId, pipelineId, pipelineStageId, ownerUserId, expectedCloseAt,
    probability: 55, customFields: { region: 'North' }, value: { amount: '123456789012.34', currencyCode: 'USD' },
  }

  it('previews and confirms exact money, ownership, participants and forecast dates in the active scope', async () => {
    findOne.mockResolvedValueOnce({ id: ownerUserId }).mockResolvedValueOnce(stage)
      .mockResolvedValueOnce({ id: ownerUserId }).mockResolvedValueOnce(stage)
    findMany.mockResolvedValueOnce([{ id: personId }]).mockResolvedValueOnce([{ id: companyId }])
      .mockResolvedValueOnce([{ id: personId }]).mockResolvedValueOnce([{ id: companyId }])
    const ctx = context()
    const preview = await create.loadBeforeRecord!(input, ctx)
    const { value, ...fields } = input
    const changes = { ...fields, valueMode: 'manual', valueCurrency: value.currencyCode, valueAmount: value.amount }
    expect(preview?.after).toEqual({ organizationId: scope.organizationId, ...changes })
    expect(preview?.display?.after).toEqual({ pipelineStageId: stage.label })
    expect(findMany.mock.calls[0][2]).toMatchObject({ ...scope, kind: 'person', deletedAt: null, id: { $in: [personId] } })
    expect(run).not.toHaveBeenCalled()
    run.mockResolvedValue(success({ id: dealId }))
    await expect(create.handler(input, ctx)).resolves.toMatchObject({ recordId: dealId, commandName: 'customers.deals.create' })
    expect(run).toHaveBeenCalledWith({ method: 'POST', path: '/customers/deals', body: { ...scope, ...changes } })
  })

  it('rejects unsupported, ambiguous and out-of-scope writes before approval', async () => {
    expect(create.inputSchema.safeParse({ title: 'No links' }).success).toBe(false)
    expect(update.inputSchema.safeParse({ dealId }).success).toBe(false)
    for (const extra of [{ organizationId: 'x' }, { closedAt: updatedAt }, { ownerId: ownerUserId }, { lossNotes: 'test' }]) {
      expect(create.inputSchema.safeParse({ ...input, ...extra }).success).toBe(false)
    }
    await expect(create.loadBeforeRecord!({ ...input, valueMode: 'line_items' }, context())).rejects.toMatchObject({
      status: 400,
      body: { error: 'A manual value includes its currency and cannot be combined with a calculated amount.' },
    })
    await expect(create.loadBeforeRecord!(input, context({ organizationId: null }))).rejects.toMatchObject({
      status: 403,
      body: { error: 'Select an authorized organization for this deal.' },
    })
    findMany.mockResolvedValue([])
    await expect(create.loadBeforeRecord!({ title: input.title, personIds: [personId] }, context())).rejects.toMatchObject({
      status: 404,
      body: { error: 'A linked customer is unavailable in this organization.' },
    })
    expect(run).not.toHaveBeenCalled()
  })

  it('previews only requested fields, preserves omitted links and forwards the approved version', async () => {
    const linkChange = { kind: 'company', action: 'link', entityId: companyId }
    const changes = { ownerUserId: null, expectedCloseAt: null, linkChange, customFields: { region: 'South' } }
    const raw = { dealId, ...changes }
    findMany.mockResolvedValue([{ id: companyId }])
    const detail = success({ deal, linkedPersonIds: [personId], customFields: { region: 'West', unrelated: true } })
    run.mockResolvedValueOnce(detail).mockResolvedValueOnce(detail).mockResolvedValueOnce(success({ ok: true }))
    const ctx = context({ expectedRecordVersions: { [dealId]: lineUpdatedAt } })
    const preview = await update.loadBeforeRecord!(raw, ctx)
    expect(preview).toMatchObject({
      recordVersion: updatedAt,
      before: { ownerUserId, linkChange: { kind: 'company', linked: false }, customFields: { region: 'West' } },
      after: changes,
    })
    expect(preview?.before.customFields).toEqual({ region: 'West' })
    await update.handler(raw, ctx)
    expect(run).toHaveBeenLastCalledWith({
      method: 'PUT', path: '/customers/deals', expectedUpdatedAt: lineUpdatedAt,
      body: { ...scope, ...changes, id: dealId },
    })
  })

  it('refuses writes to another organization or unlinking the last customer', async () => {
    findMany.mockResolvedValue([{ id: personId }])
    run.mockResolvedValueOnce(success({ deal: { ...deal, organizationId: 'other' } }))
      .mockResolvedValueOnce(success({ deal, linkedPersonIds: [personId] }))
    await expect(update.handler({ dealId, title: 'Wrong scope' }, context())).rejects.toThrow(/organization/)
    await expect(update.handler({
      dealId, linkChange: { kind: 'person', entityId: personId, action: 'unlink' },
    }, context())).rejects.toThrow(/at least one/)
    expect(run.mock.calls.map(([request]) => request.method)).toEqual(['GET', 'GET'])
  })
})

describe('deal stage approval', () => {
  function stageFixture(reopen = false) {
    const stored = {
      ...deal, status: reopen ? 'lost' : 'open', closureOutcome: reopen ? 'lost' : null,
      pipelineStageId: null as string | null, probability: 25,
    }
    const target = { ...stage, defaultProbability: 10 }
    const pipeline = { id: pipelineId, stageProbabilitiesEnabled: true }
    findOne.mockImplementation(async (_em, entity) => {
      if (entity === CustomerDeal) return stored
      if (entity === CustomerPipelineStage) return target
      if (entity === CustomerPipeline) return pipeline
      return null
    })
    findMany.mockResolvedValue([{ id: personId }])
    // The detail API can display a fallback ID even when no stage is stored.
    run.mockImplementation(async ({ method }) => method === 'GET'
      ? success({ deal: { ...stored, pipelineStageId } })
      : success({ id: dealId }))
    return { stored, target, pipeline }
  }

  it.each(['create_deal', 'update_deal', 'reopen_deal'])(
    'pins the effective stage probability through raw MCP review and confirmation for %s',
    async (name) => {
      const { checkRecordVersion } = await import('@open-mercato/ai-assistant/modules/ai_assistant/lib/pending-action-recheck')
      const { target } = stageFixture(name === 'reopen_deal')
      const writer = tool(name)
      const create = name === 'create_deal'
      const recordId = create ? 'new' : dealId
      const raw = create ? { title: 'Field equipment', personIds: [personId], pipelineStageId } : { dealId, pipelineStageId }
      const ctx = context()
      const preview = await writer.loadBeforeRecord!(raw, ctx)
      expect(preview).toMatchObject({
        recordId,
        before: create ? {} : { probability: 25 },
        after: { pipelineStageId, probability: 10 },
        display: { fieldLabels: { probability: 'Probability' }, after: { probability: '10%' } },
      })
      if (!create) expect(preview?.display?.before).toMatchObject({ probability: '25%' })
      const version = preview!.recordVersion!
      expect(version).toMatch(new RegExp(`^${create ? 'new' : updatedAt}:[a-f0-9]{64}$`))
      const action = {
        channel: 'mcp', agentId: 'ai_assistant.raw_tool', normalizedInput: raw, targetRecordId: recordId,
        recordVersion: version, records: null,
      } as unknown as import('@open-mercato/ai-assistant/modules/ai_assistant/data/entities').AiPendingAction
      const recheck = () => checkRecordVersion(
        action, writer as unknown as import('@open-mercato/ai-assistant/modules/ai_assistant/lib/types').AiToolDefinition,
        { ...scope, userId: 'user-1', container: ctx.container, userFeatures: ctx.userFeatures, isSuperAdmin: false },
      )
      await expect(recheck()).resolves.toMatchObject({ ok: true })
      const approved = { ...ctx, approvedPendingActionId, expectedRecordVersions: { [recordId]: version } }
      await expect(writer.handler(raw, approved)).resolves.toMatchObject({ after: { probability: 10 } })
      const request = run.mock.calls.at(-1)?.[0]
      expect(request).toMatchObject({
        method: name === 'update_deal' ? 'PUT' : 'POST',
        query: { expectedDealStageVersion: version.slice(-64) },
        body: { pipelineStageId },
      })
      expect(request.body).not.toHaveProperty('probability')
      expect(request.expectedUpdatedAt).toBe(create ? undefined : updatedAt)
      run.mockClear()
      target.defaultProbability = 90
      await expect(recheck()).resolves.toMatchObject({ ok: false, status: 412, code: 'stale_version' })
      await expect(writer.handler(raw, approved)).rejects.toMatchObject({ status: 412 })
      await expect(writer.handler(raw, { ...ctx, approvedPendingActionId })).rejects.toMatchObject({ status: 412 })
      expect(run.mock.calls.filter(([request]) => request.method !== 'GET')).toHaveLength(0)
    },
  )

  it.each([0, null])('preserves an explicitly supplied probability of %s when the stage default changes', async (probability) => {
    const { target } = stageFixture()
    for (const name of ['create_deal', 'update_deal']) {
      const raw = name === 'create_deal'
        ? { title: 'Field equipment', personIds: [personId], pipelineStageId, probability }
        : { dealId, pipelineStageId, probability }
      const writer = tool(name)
      const preview = await writer.loadBeforeRecord!(raw, context())
      expect(preview?.after).toMatchObject({ probability })
      target.defaultProbability += 10
      const approved = context({ approvedPendingActionId, expectedRecordVersions: { [preview!.recordId]: preview!.recordVersion! } })
      await writer.handler(raw, approved)
      expect(run).toHaveBeenLastCalledWith(expect.objectContaining({ body: expect.objectContaining({ probability }) }))
      await expect(writer.handler({ ...raw, probability: 45 }, approved)).rejects.toMatchObject({ status: 412 })
    }
    expect(findOne.mock.calls.some(([, entity]) => entity === CustomerPipeline)).toBe(false)
  })

  it('keeps a manual probability on the same stored stage and when stage defaults are disabled', async () => {
    const { stored, pipeline } = stageFixture()
    const update = tool('update_deal')
    const raw = { dealId, pipelineStageId }
    stored.pipelineStageId = pipelineStageId
    expect((await update.loadBeforeRecord!(raw, context()))?.after).not.toHaveProperty('probability')
    stored.pipelineStageId = null
    pipeline.stageProbabilitiesEnabled = false
    const preview = await update.loadBeforeRecord!(raw, context())
    expect(preview?.after).not.toHaveProperty('probability')
    pipeline.stageProbabilitiesEnabled = true
    const approved = context({ approvedPendingActionId, expectedRecordVersions: { [dealId]: preview!.recordVersion! } })
    await expect(update.handler(raw, approved)).rejects.toMatchObject({ status: 412 })
  })

  it('refuses to combine a deal detail preview and a stored stage from different versions', async () => {
    stageFixture()
    run.mockResolvedValueOnce(success({ deal: { ...deal, updatedAt: lineUpdatedAt } }))
    await expect(tool('update_deal').loadBeforeRecord!({ dealId, pipelineStageId }, context()))
      .rejects.toMatchObject({ status: 412, body: { code: 'stale_version' } })
  })

  it('does not disclose a hidden default on the new deal preview', async () => {
    stageFixture()
    const fixture = createRecordAccessFixture({ fieldLevels: { 'customers:customer_deal': { probability: 'hidden' } } })
    const ctx = makeCtx({ userFeatures: ['customers.*'] })
    ctx.container.resolve.mockImplementation((name: string) => {
      if (name === 'em') return ctx.em
      if (name === 'accessScopeQueryHook') return fixture.queryHook
      if (name === 'accessScopeFieldHook') return fixture.fieldHook
      return undefined
    })
    const raw = { title: 'Field equipment', personIds: [personId], pipelineStageId }
    await expect(tool('create_deal').loadBeforeRecord!(raw, ctx as unknown as CustomersToolContext))
      .rejects.toMatchObject({ status: 403 })
    expect(run).not.toHaveBeenCalled()
  })
})

describe('reopen and deal history', () => {
  const reopen = tool('reopen_deal')
  const lost = { ...deal, status: 'lost', closedAt: updatedAt, closureOutcome: 'lost', lossNotes: 'Budget' }
  const input = { dealId, pipelineStageId }

  it('clears closure metadata via the dedicated permission-gated operation', async () => {
    expect(reopen.requiredFeatures).toEqual(['customers.deals.manage', 'sales.reopen'])
    findOne.mockResolvedValueOnce(lost).mockResolvedValueOnce(stage).mockResolvedValueOnce(stage)
      .mockResolvedValueOnce(lost).mockResolvedValueOnce(stage).mockResolvedValueOnce(stage)
    const ctx = context()
    const preview = await reopen.loadBeforeRecord!(input, ctx)
    expect(preview).toMatchObject({
      recordVersion: expect.stringMatching(new RegExp(`^${updatedAt}:[a-f0-9]{64}$`)),
      before: { lossNotes: 'Budget', closureOutcome: 'lost', closedAt: updatedAt },
      after: { pipelineStageId, status: 'open', closureOutcome: null, closedAt: null, lossNotes: null, lossReasonId: null },
    })
    expect(run).not.toHaveBeenCalled()
    run.mockResolvedValue(success({ ok: true }))
    await reopen.handler(input, ctx)
    expect(run).toHaveBeenCalledWith({
      method: 'POST', path: '/customers/deals/reopen', expectedUpdatedAt: updatedAt,
      body: { id: dealId, pipelineStageId },
    })
  })

  it('rejects open deals, terminal stages and stages in another pipeline', async () => {
    await expect(reopen.loadBeforeRecord!(input, context({ userFeatures: ['customers.deals.manage'] }))).rejects.toThrow(/sales.reopen/)
    expect(findOne).not.toHaveBeenCalled()
    findOne.mockResolvedValueOnce(deal)
      .mockResolvedValueOnce(lost).mockResolvedValueOnce({ ...stage, label: 'Won' })
      .mockResolvedValueOnce(lost).mockResolvedValueOnce({ ...stage, pipelineId: personId })
    await expect(reopen.handler(input, context())).rejects.toMatchObject({
      status: 409,
      body: { error: 'The deal is already open.' },
    })
    await expect(reopen.handler(input, context())).rejects.toThrow(/open stage/)
    await expect(reopen.handler(input, context())).rejects.toThrow(/pipeline/)
    expect(run).not.toHaveBeenCalled()
  })

  it('returns the CRM stage timeline and current closure without unrelated detail', async () => {
    const stageTransitions = [{ stageId: pipelineStageId, transitionedAt: updatedAt }]
    run.mockResolvedValue(success({ deal: lost, stageTransitions, customFields: { unrelated: true } }))
    const result = await tool('get_deal_history').handler({ dealId }, context())
    expect(run).toHaveBeenCalledWith({ method: 'GET', path: '/customers/deals/' + dealId, query: { include: 'stages' } })
    expect(result).toMatchObject({ dealId, stageTransitions, status: 'lost', closedAt: updatedAt, lossNotes: 'Budget' })
    expect(result).not.toHaveProperty('customFields')
  })
})

describe('deal lines', () => {
  const manage = tool('manage_deal_line_item')
  const line = { name: 'Valve', quantity: '2', unitPrice: { amount: '12.3', currencyCode: 'USD' } }
  const existing = { ...line, id: lineId, dealId, updatedAt: lineUpdatedAt }
  const page = { items: [existing], total: 1, dealUpdatedAt: updatedAt }

  it('reviews a specific line with a scoped list request', async () => {
    run.mockResolvedValue(success(page))
    await expect(tool('list_deal_line_items').handler({ dealId, lineId }, context())).resolves.toEqual(page)
    expect(run).toHaveBeenCalledWith({
      method: 'GET', path: '/customers/deal-line-items',
      query: { dealId, id: lineId, page: 1, pageSize: 50 },
    })
  })

  it('uses the approved request ID for replay and explicitly previews a calculated value', async () => {
    const raw = { dealId, action: 'create', line: { ...line, unitPrice: { ...line.unitPrice, amount: '12.30' } }, valueMode: 'line_items' }
    run.mockResolvedValueOnce(success(page)).mockResolvedValueOnce(success(existing))
    const preview = await manage.loadBeforeRecord!(raw, context())
    expect(preview).toMatchObject({ recordVersion: updatedAt, after: { ...line, valueMode: 'line_items' } })
    const ctx = context({ expectedRecordVersions: { [dealId]: updatedAt }, approvedPendingActionId })
    await expect(manage.handler(raw, ctx)).resolves.toMatchObject({ recordId: lineId, dealId })
    expect(run).toHaveBeenLastCalledWith({
      method: 'POST', path: '/customers/deal-line-items',
      body: { ...line, dealId, valueMode: 'line_items', expectedDealUpdatedAt: updatedAt, clientMutationId: approvedPendingActionId },
    })
  })

  it.each(['update', 'delete'])('binds %s to both the line and parent deal versions', async (action) => {
    const raw = { dealId, lineId, action, ...(action === 'update' ? { line: { quantity: '3' } } : {}) }
    run.mockResolvedValueOnce(success(page)).mockResolvedValueOnce(success(existing))
    const preview = await manage.loadBeforeRecord!(raw, context())
    const version = lineUpdatedAt + '|' + updatedAt
    expect(preview).toMatchObject({ recordVersion: version, before: { quantity: '2' } })
    expect(typeof manage.isDestructive === 'function' && manage.isDestructive(raw)).toBe(action === 'delete')
    await manage.handler(raw, context({ expectedRecordVersions: { [lineId]: version } }))
    const expected = { id: lineId, expectedDealUpdatedAt: updatedAt }
    expect(run).toHaveBeenLastCalledWith({
      path: '/customers/deal-line-items', expectedUpdatedAt: lineUpdatedAt,
      ...(action === 'delete' ? { method: 'DELETE', query: expected } : { method: 'PUT', body: { ...expected, quantity: '3' } }),
    })
  })

  it('refuses mismatched parent IDs, incomplete new lines and ignored edit fields', async () => {
    run.mockResolvedValue(success({ ...page, items: [{ ...existing, dealId: personId }] }))
    await expect(manage.loadBeforeRecord!({ dealId, lineId, action: 'delete' }, context())).rejects.toThrow(/unavailable/)
    expect(manage.inputSchema.safeParse({ dealId, action: 'create', line: { quantity: '1' } }).success).toBe(false)
    expect(manage.inputSchema.safeParse({ dealId, action: 'delete', lineId, line }).success).toBe(false)
    expect(run).toHaveBeenCalledTimes(1)
  })
})

describe('CRM reporting', () => {
  const summary = tool('summarize_deals')
  const aggregate = tool('aggregate_deals')

  afterEach(() => jest.useRealTimers())

  it('exposes UTC boundaries and suppresses mixed-currency totals without a common base', async () => {
    jest.useFakeTimers().setSystemTime(new Date(updatedAt))
    run.mockResolvedValue(success({
      baseCurrencyCode: null, pipelineValue: { value: 0 }, wonThisQuarter: { value: 0, dealsClosed: 3 },
    }))
    const result = await summary.handler({ range: '6m' }, context())
    expect(run).toHaveBeenCalledWith({ method: 'GET', path: '/customers/deals/summary', query: { range: '6m' } })
    expect(result).toMatchObject({
      pipelineValue: null, wonThisQuarter: { dealsClosed: 3 },
      window: { fromInclusive: '2025-10-01T00:00:00.000Z', toExclusive: '2026-04-01T00:00:00.000Z', timezone: 'UTC' },
    })
    expect(result).not.toHaveProperty('wonThisQuarter.value')
  })

  it('does not expose organization-wide totals to record-restricted users', async () => {
    const fixture = createRecordAccessFixture({
      decisions: { 'customers:customer_deal': { kind: 'deny', reason: 'not-shared' } },
    })
    const ctx = makeCtx()
    ctx.container.resolve.mockImplementation((name: string) => {
      if (name === 'accessScopeQueryHook') return fixture.queryHook
      if (name === 'accessScopeFieldHook') return fixture.fieldHook
      return undefined
    })
    await expect(summary.handler({}, ctx as unknown as CustomersToolContext)).rejects.toThrow(/record restrictions/)
    expect(run).not.toHaveBeenCalled()
  })

  it('propagates filters the board requires as advanced rules, preserving native amounts and missing rates', async () => {
    const byCurrency = [{ currency: 'USD', count: 141, totalExact: '112345678901.23' }]
    run.mockResolvedValue(success({
      baseCurrencyCode: 'EUR',
      perStage: [{ stageId: pipelineStageId, count: 141, openCount: 0, byCurrency, convertedAll: false, missingRateCurrencies: ['USD'] }],
    }))
    const input = {
      ownerUserId, pipelineId, pipelineStageId, valueCurrency: 'USD', dealIds: [dealId],
      closedAtFrom: lineUpdatedAt, closedAtTo: updatedAt, status: 'won',
    }
    await expect(aggregate.handler(input, context())).resolves.toMatchObject({
      filters: input, totalMatched: 141, convertedAll: false, missingRateCurrencies: ['USD'], perStage: [{ byCurrency }],
    })
    const request = run.mock.calls[0][0]
    expect(request).toMatchObject({
      method: 'GET', path: '/customers/deals/aggregate',
      query: { ownerUserId, pipelineId, closedAtFrom: lineUpdatedAt, closedAtTo: updatedAt, status: 'won' },
    })
    expect(deserializeTree(request.query)?.root).toMatchObject({
      combinator: 'and',
      children: [
        { field: 'pipeline_stage_id', operator: 'is', value: pipelineStageId },
        { field: 'value_currency', operator: 'is', value: 'USD' },
        { field: 'id', operator: 'is_any_of', value: [dealId] },
      ],
    })
  })

  it('refuses to ignore invalid date ranges or unknown filters', async () => {
    await expect(aggregate.handler({ closedAtFrom: updatedAt, closedAtTo: lineUpdatedAt }, context())).rejects.toThrow(/range/)
    await expect(aggregate.handler({ amountGreaterThan: '42' }, context())).rejects.toThrow()
    await expect(summary.handler({ ownerUserId }, context())).rejects.toThrow()
    expect(run).not.toHaveBeenCalled()
  })
})
