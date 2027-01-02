/**
 * Step 5.13 — unit coverage for `customers.update_deal_stage`, the first
 * mutation-capable tool in the customers pack. The tool drives the full
 * pending-action approval contract end-to-end:
 *
 * - `isMutation: true` flag is set (the Step 5.6 runtime wrapper keys off
 *   this flag to intercept the call and emit a `mutation-preview-card`).
 * - `requiredFeatures` matches an existing ACL feature (`customers.deals.manage`).
 * - `loadBeforeRecord` snapshots raw status/stage ids plus display labels
 *   with the deal's `updatedAt` and stage settings as the recordVersion — the Step 5.8 confirm
 *   route uses that version to reject stale writes (`stale_version` 412).
 * - `loadBeforeRecord` returns `null` when the deal is outside the caller's
 *   tenant / organization scope — the Step 5.8 route turns that into a 404.
 * - `handler` delegates to the `customers.deals.update` command via the
 *   shared `commandBus` so all downstream side effects (audit log,
 *   `customers.deal.updated` event, query index refresh, notifications)
 *   match a direct API write.
 * - `handler` is tenant-scoped and carries the organization id through to
 *   the command context.
 * - Validation: exactly one of `toPipelineStageId` / `toStage` must be set.
 */
/**
 * Phase 4 of `2026-04-27-ai-tools-api-backed-dry-refactor.md`: the
 * confirmed handler now executes the write through the in-process API
 * operation runner over `PUT /api/customers/deals`. Pending-action
 * contract, prepare/preview, mutation policy, and `loadBeforeRecord`
 * are unchanged.
 */
const findOneWithDecryptionMock = jest.fn()
const findWithDecryptionMock = jest.fn(async (..._args: unknown[]): Promise<Record<string, unknown>[]> => [])
const runMock = jest.fn()
const createRunnerMock = jest.fn((..._args: unknown[]) => ({ run: runMock }))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => findWithDecryptionMock(...args),
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryptionMock(...args),
}))

jest.mock('@open-mercato/shared/lib/crud/custom-fields', () => ({
  loadCustomFieldValues: jest.fn(),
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

import './scope-fixture'
import dealsAiTools from '../../ai-tools/deals-pack'
import { CustomerDeal, CustomerPipeline, CustomerPipelineStage } from '../../data/entities'
import { createRecordAccessFixture } from '@open-mercato/shared/lib/access/__fixtures__/recordAccessFixture'
import { knownFeatureIds } from './shared'

function findTool(name: string) {
  const tool = dealsAiTools.find((entry) => entry.name === name)
  if (!tool) throw new Error(`tool ${name} missing`)
  return tool
}

type FakeContainer = {
  resolve: jest.Mock
}

function makeMutationCtx(options: {
  tenantId?: string | null
  organizationId?: string | null
  allowedOrganizationIds?: string[]
  em?: { findOne: jest.Mock }
  userFeatures?: string[]
} = {}) {
  const em = options.em ?? { findOne: jest.fn() }
  const container: FakeContainer = {
    resolve: jest.fn((name: string) => {
      if (name === 'moduleConfigService') return undefined
      if (name === 'em') return em
      throw new Error(`unexpected resolve: ${name}`)
    }),
  }
  return {
    tenantId: 'tenantId' in options ? options.tenantId : 'tenant-1',
    organizationId: 'organizationId' in options ? options.organizationId : 'org-1',
    allowedOrganizationIds: options.allowedOrganizationIds,
    userId: 'user-1',
    container: container as unknown as import('awilix').AwilixContainer,
    userFeatures: options.userFeatures ?? ['customers.deals.manage'],
    isSuperAdmin: false,
    em,
  }
}

const DEAL_ID = '8b1d0f8f-5c5c-4c5f-9c5c-9c5c9c5c9c5c'
const STAGE_ID = 'a1b2c3d4-e5f6-4f01-8f02-0123456789ab'
const WIN_STAGE_ID = 'd1b2c3d4-e5f6-4f01-8f02-0123456789ab'

describe('customers.update_deal_stage — contract', () => {
  const tool = findTool('customers.update_deal_stage')

  beforeEach(() => {
    findOneWithDecryptionMock.mockReset()
    findWithDecryptionMock.mockReset()
    findWithDecryptionMock.mockResolvedValue([])
    runMock.mockReset()
    createRunnerMock.mockClear()
  })

  it('declares isMutation=true', () => {
    expect(tool.isMutation).toBe(true)
  })

  it('declares an existing ACL feature', () => {
    expect(tool.requiredFeatures).toContain('customers.deals.manage')
    for (const feature of tool.requiredFeatures ?? []) {
      expect(knownFeatureIds.has(feature)).toBe(true)
    }
  })

  it('declares a loadBeforeRecord resolver', () => {
    expect(typeof tool.loadBeforeRecord).toBe('function')
  })

  it('requires dealId to be a UUID', () => {
    const result = tool.inputSchema.safeParse({ dealId: 'not-a-uuid', toStage: 'won' })
    expect(result.success).toBe(false)
  })

  it('rejects input without toPipelineStageId or toStage', () => {
    const result = tool.inputSchema.safeParse({ dealId: DEAL_ID })
    expect(result.success).toBe(false)
  })

  it('rejects input with both toPipelineStageId and toStage', () => {
    const result = tool.inputSchema.safeParse({
      dealId: DEAL_ID,
      toPipelineStageId: STAGE_ID,
      toStage: 'won',
    })
    expect(result.success).toBe(false)
  })

  it('accepts toStage only', () => {
    const result = tool.inputSchema.safeParse({ dealId: DEAL_ID, toStage: 'won' })
    expect(result.success).toBe(true)
  })

  it('accepts toPipelineStageId only', () => {
    const result = tool.inputSchema.safeParse({ dealId: DEAL_ID, toPipelineStageId: STAGE_ID })
    expect(result.success).toBe(true)
  })

  it('refuses to discard unknown closure fields', () => {
    expect(tool.inputSchema.safeParse({ dealId: DEAL_ID, toStage: 'lost', lossReason: 'Unknown' }).success).toBe(false)
  })
})

describe('customers.update_deal_stage — loadBeforeRecord', () => {
  const tool = findTool('customers.update_deal_stage')

  beforeEach(() => {
    findOneWithDecryptionMock.mockReset()
    findWithDecryptionMock.mockReset()
    findWithDecryptionMock.mockResolvedValue([])
    runMock.mockReset()
    createRunnerMock.mockClear()
  })

  it('returns current and proposed stage snapshots keyed to updatedAt and stage configuration', async () => {
    const updatedAt = new Date('2026-04-18T12:00:00Z')
    findOneWithDecryptionMock
      .mockResolvedValueOnce({
        id: DEAL_ID,
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        status: 'open',
        pipelineStage: 'Prospect',
        pipelineStageId: STAGE_ID,
        updatedAt,
      })
      .mockResolvedValueOnce({ id: 'b1b2c3d4-e5f6-4f01-8f02-0123456789ab', label: 'Negotiation' })
    const targetStageId = 'b1b2c3d4-e5f6-4f01-8f02-0123456789ab'
    const ctx = makeMutationCtx()
    const before = await tool.loadBeforeRecord!(
      { dealId: DEAL_ID, toPipelineStageId: targetStageId } as any,
      ctx as any,
    )
    expect(before).toEqual({
      recordId: DEAL_ID,
      entityType: 'customers.deal',
      recordVersion: expect.stringMatching(/^2026-04-18T12:00:00\.000Z:[0-9a-f]{64}$/),
      before: {
        status: 'open',
        pipelineStageId: STAGE_ID,
        closureOutcome: null,
        lossReasonId: null,
        lossNotes: null,
      },
      after: {
        status: 'open',
        pipelineStageId: targetStageId,
        closureOutcome: null,
        lossReasonId: null,
        lossNotes: null,
      },
      display: {
        fieldLabels: {
          status: 'Status',
          pipelineStageId: 'Pipeline stage',
          closureOutcome: 'Closure outcome',
          lossReasonId: 'Loss reason',
          lossNotes: 'Loss notes',
        },
        before: {
          status: 'Open',
          pipelineStageId: 'Prospect',
        },
        after: {
          status: 'Open',
          pipelineStageId: 'Negotiation',
        },
      },
    })
  })

  it('previews the canonical stage for an explicit outcome on a neutral closed status', async () => {
    const pipelineId = 'c1b2c3d4-e5f6-4f01-8f02-0123456789ab'
    findOneWithDecryptionMock.mockResolvedValueOnce({
      id: DEAL_ID, tenantId: 'tenant-1', organizationId: 'org-1', status: 'open',
      pipelineStage: 'Prospect', pipelineStageId: STAGE_ID, pipelineId,
    })
    findWithDecryptionMock.mockResolvedValueOnce([{ id: WIN_STAGE_ID, pipelineId, label: 'Won', order: 7 }])
    const input = { dealId: DEAL_ID, toStage: 'closed', closureOutcome: 'won' }
    const preview = await tool.loadBeforeRecord!(input, makeMutationCtx() as never)
    expect(preview?.after).toMatchObject({ status: 'closed', closureOutcome: 'won', pipelineStageId: WIN_STAGE_ID })
    expect(preview?.display?.after?.pipelineStageId).toBe('Won')
    expect(runMock).not.toHaveBeenCalled()
  })

  it('previews the terminal stage and derived closure outcome for a won status flip', async () => {
    const updatedAt = new Date('2026-04-18T12:00:00Z')
    const winStage = {
      id: WIN_STAGE_ID,
      pipelineId: 'c1b2c3d4-e5f6-4f01-8f02-0123456789ab',
      label: 'Win',
      order: 7,
    }
    findOneWithDecryptionMock.mockResolvedValueOnce({
      id: DEAL_ID,
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      status: 'open',
      pipelineStage: 'Prospect',
      pipelineStageId: STAGE_ID,
      pipelineId: winStage.pipelineId,
      closureOutcome: null,
      lossReasonId: null,
      lossNotes: null,
      updatedAt,
    })
    findWithDecryptionMock.mockResolvedValueOnce([winStage])
    const ctx = makeMutationCtx()
    const before = await tool.loadBeforeRecord!(
      { dealId: DEAL_ID, toStage: 'won' } as any,
      ctx as any,
    )
    expect(before).toEqual({
      recordId: DEAL_ID,
      entityType: 'customers.deal',
      recordVersion: expect.stringMatching(/^2026-04-18T12:00:00\.000Z:[0-9a-f]{64}$/),
      before: {
        status: 'open',
        pipelineStageId: STAGE_ID,
        closureOutcome: null,
        lossReasonId: null,
        lossNotes: null,
      },
      after: {
        status: 'win',
        pipelineStageId: WIN_STAGE_ID,
        closureOutcome: 'won',
        lossReasonId: null,
        lossNotes: null,
      },
      display: {
        fieldLabels: {
          status: 'Status',
          pipelineStageId: 'Pipeline stage',
          closureOutcome: 'Closure outcome',
          lossReasonId: 'Loss reason',
          lossNotes: 'Loss notes',
        },
        before: {
          status: 'Open',
          pipelineStageId: 'Prospect',
        },
        after: {
          status: 'Win',
          pipelineStageId: 'Win',
          closureOutcome: 'Won',
        },
      },
    })
  })

  it('previews the cleared closure outcome and loss columns for a reopen status flip', async () => {
    const updatedAt = new Date('2026-04-18T12:00:00Z')
    const deal = {
      id: DEAL_ID,
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      status: 'won',
      pipelineStage: 'Win',
      pipelineStageId: WIN_STAGE_ID,
      pipelineId: 'c1b2c3d4-e5f6-4f01-8f02-0123456789ab',
      closureOutcome: 'won',
      lossReasonId: 'e1b2c3d4-e5f6-4f01-8f02-0123456789ab',
      lossNotes: 'Pricing objection',
      updatedAt,
    }
    findOneWithDecryptionMock.mockResolvedValueOnce(deal)
    const ctx = makeMutationCtx({ userFeatures: ['customers.deals.manage', 'sales.reopen'] })
    const before = await tool.loadBeforeRecord!(
      { dealId: DEAL_ID, toStage: 'open' } as any,
      ctx as any,
    )
    expect(before?.before).toEqual({
      status: 'won',
      pipelineStageId: WIN_STAGE_ID,
      closureOutcome: 'won',
      lossReasonId: 'e1b2c3d4-e5f6-4f01-8f02-0123456789ab',
      lossNotes: 'Pricing objection',
    })
    expect(before?.after).toEqual({
      status: 'open',
      pipelineStageId: WIN_STAGE_ID,
      closureOutcome: null,
      lossReasonId: null,
      lossNotes: null,
    })
    expect(before?.display?.after).toEqual({
      status: 'Open',
      pipelineStageId: 'Win',
      closureOutcome: '—',
    })
  })

  it.each(['Closed', 'CLOSED'])(
    'previews loss details clearing for the neutral %s status spelling',
    async (statusSpelling) => {
      const updatedAt = new Date('2026-04-18T12:00:00Z')
      const deal = {
        id: DEAL_ID,
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        status: 'lost',
        pipelineStage: 'Lost',
        pipelineStageId: WIN_STAGE_ID,
        pipelineId: 'c1b2c3d4-e5f6-4f01-8f02-0123456789ab',
        closureOutcome: 'lost',
        lossReasonId: 'e1b2c3d4-e5f6-4f01-8f02-0123456789ab',
        lossNotes: 'Pricing objection',
        updatedAt,
      }
      findOneWithDecryptionMock.mockResolvedValueOnce(deal)
      const ctx = makeMutationCtx()
      const before = await tool.loadBeforeRecord!(
        { dealId: DEAL_ID, toStage: statusSpelling } as any,
        ctx as any,
      )
      expect(before?.after).toEqual({
        status: 'closed',
        pipelineStageId: WIN_STAGE_ID,
        closureOutcome: null,
        lossReasonId: null,
        lossNotes: null,
      })
    },
  )

  it('returns null when the deal is missing', async () => {
    findOneWithDecryptionMock.mockResolvedValue(null)
    const ctx = makeMutationCtx()
    const before = await tool.loadBeforeRecord!(
      { dealId: DEAL_ID, toStage: 'won' } as any,
      ctx as any,
    )
    expect(before).toBeNull()
  })

  it('returns null for cross-tenant rows', async () => {
    findOneWithDecryptionMock.mockResolvedValue({
      id: DEAL_ID,
      tenantId: 'tenant-2', // foreign tenant
      organizationId: 'org-1',
      status: 'open',
      updatedAt: new Date(),
    })
    const ctx = makeMutationCtx({ tenantId: 'tenant-1' })
    const before = await tool.loadBeforeRecord!(
      { dealId: DEAL_ID, toStage: 'won' } as any,
      ctx as any,
    )
    expect(before).toBeNull()
  })

  it('returns null for cross-org rows when caller is org-scoped', async () => {
    findOneWithDecryptionMock.mockResolvedValue({
      id: DEAL_ID,
      tenantId: 'tenant-1',
      organizationId: 'org-2', // foreign org
      status: 'open',
      updatedAt: new Date(),
    })
    const ctx = makeMutationCtx({ organizationId: 'org-1' })
    const before = await tool.loadBeforeRecord!(
      { dealId: DEAL_ID, toStage: 'won' } as any,
      ctx as any,
    )
    expect(before).toBeNull()
  })

  it('keeps the approval preview and update in the allowed organizations without a selection', async () => {
    findOneWithDecryptionMock.mockResolvedValue({
      id: DEAL_ID,
      tenantId: 'tenant-1',
      organizationId: 'org-2',
      status: 'open',
      updatedAt: new Date(),
    })
    const ctx = makeMutationCtx({ organizationId: null, allowedOrganizationIds: ['org-1'] })
    const input = { dealId: DEAL_ID, toStage: 'won' }

    await expect(tool.loadBeforeRecord!(input, ctx as never)).resolves.toBeNull()
    await expect(tool.handler(input, ctx as never)).rejects.toThrow(/not accessible/)
    for (const [, , where] of findOneWithDecryptionMock.mock.calls) {
      expect(where).toMatchObject({ tenantId: 'tenant-1', organizationId: { $in: ['org-1'] } })
    }
    expect(runMock).not.toHaveBeenCalled()
  })

  it('throws when tenantId is missing', async () => {
    const ctx = makeMutationCtx({ tenantId: null })
    await expect(
      tool.loadBeforeRecord!({ dealId: DEAL_ID, toStage: 'won' } as any, ctx as any),
    ).rejects.toThrow(/Tenant context/)
  })
})

describe('customers.update_deal_stage — prepare phase issues no API write', () => {
  const tool = findTool('customers.update_deal_stage')

  beforeEach(() => {
    findOneWithDecryptionMock.mockReset()
    findWithDecryptionMock.mockReset()
    findWithDecryptionMock.mockResolvedValue([])
    runMock.mockReset()
    createRunnerMock.mockClear()
  })

  it('loadBeforeRecord does NOT invoke the API operation runner', async () => {
    findOneWithDecryptionMock.mockResolvedValue({
      id: DEAL_ID,
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      status: 'open',
      pipelineStage: 'Prospect',
      pipelineStageId: STAGE_ID,
      updatedAt: new Date('2026-04-18T12:00:00Z'),
    })
    const ctx = makeMutationCtx()
    await tool.loadBeforeRecord!(
      { dealId: DEAL_ID, toStage: 'won' } as any,
      ctx as any,
    )
    expect(runMock).not.toHaveBeenCalled()
    expect(createRunnerMock).not.toHaveBeenCalled()
  })
})

describe('customers.update_deal_stage — handler delegates to API runner', () => {
  const tool = findTool('customers.update_deal_stage')

  beforeEach(() => {
    findOneWithDecryptionMock.mockReset()
    findWithDecryptionMock.mockReset()
    findWithDecryptionMock.mockResolvedValue([])
    runMock.mockReset()
    createRunnerMock.mockClear()
  })

  it('issues PUT /customers/deals with pipelineStageId and id+tenant+org body shape', async () => {
    const initialUpdatedAt = new Date('2026-04-18T12:00:00Z')
    const laterUpdatedAt = new Date('2026-04-18T13:00:00Z')
    findOneWithDecryptionMock
      .mockResolvedValueOnce({
        id: DEAL_ID,
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        status: 'open',
        pipelineStage: 'Prospect',
        pipelineStageId: null,
        updatedAt: initialUpdatedAt,
      })
      .mockResolvedValueOnce({ id: STAGE_ID, label: 'Negotiation' })
      .mockResolvedValueOnce({ id: STAGE_ID, defaultProbability: null })
      .mockResolvedValueOnce({
        id: DEAL_ID,
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        status: 'open',
        pipelineStage: 'Negotiation',
        pipelineStageId: STAGE_ID,
        updatedAt: laterUpdatedAt,
      })
    runMock.mockResolvedValue({ success: true, statusCode: 200, data: { ok: true } })
    const ctx = makeMutationCtx()
    const result = await tool.handler(
      { dealId: DEAL_ID, toPipelineStageId: STAGE_ID },
      ctx as any,
    )
    expect(runMock).toHaveBeenCalledTimes(1)
    const operation = runMock.mock.calls[0][0]
    expect(operation.method).toBe('PUT')
    expect(operation.path).toBe('/customers/deals')
    expect(operation.body).toEqual({
      id: DEAL_ID,
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      pipelineStageId: STAGE_ID,
    })
    expect(result).toMatchObject({
      recordId: DEAL_ID,
      commandName: 'customers.deals.update',
      before: {
        status: 'open',
        pipelineStage: 'Prospect',
        pipelineStageId: null,
      },
      after: {
        status: 'open',
        pipelineStage: 'Negotiation',
        pipelineStageId: STAGE_ID,
      },
    })
  })

  it('issues PUT /customers/deals with status when toStage is provided', async () => {
    findOneWithDecryptionMock
      .mockResolvedValueOnce({
        id: DEAL_ID,
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        status: 'open',
        pipelineStage: null,
        pipelineStageId: null,
        updatedAt: new Date(),
      })
      .mockResolvedValueOnce({
        id: DEAL_ID,
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        status: 'won',
        pipelineStage: null,
        pipelineStageId: null,
        updatedAt: new Date(),
      })
    runMock.mockResolvedValue({ success: true, statusCode: 200, data: { ok: true } })
    const ctx = makeMutationCtx()
    await tool.handler({ dealId: DEAL_ID, toStage: 'won' }, ctx as any)
    const operation = runMock.mock.calls[0][0]
    expect(operation.method).toBe('PUT')
    expect(operation.path).toBe('/customers/deals')
    expect(operation.body.status).toBe('win')
    expect(operation.body.pipelineStageId).toBeUndefined()
    expect(operation.body.id).toBe(DEAL_ID)
    expect(operation.body.tenantId).toBe('tenant-1')
    expect(operation.body.organizationId).toBe('org-1')
  })

  it('previews and executes the same loss reason, notes and version for a canonical stage ID', async () => {
    const pipelineId = 'c1b2c3d4-e5f6-4f01-8f02-0123456789ab'
    const reasonId = 'e1b2c3d4-e5f6-4f01-8f02-0123456789ab'
    const version = '2026-04-18T12:00:00.000Z'
    const deal = {
      id: DEAL_ID, tenantId: 'tenant-1', organizationId: 'org-1', status: 'open',
      updatedAt: new Date(version), pipelineId,
    }
    const input = {
      dealId: DEAL_ID, toPipelineStageId: STAGE_ID, closureOutcome: 'lost',
      lossReasonId: reasonId, lossNotes: 'Budget frozen',
    }
    const stage = { id: STAGE_ID, pipelineId, label: 'Lost', defaultProbability: 0 }
    const pipeline = { id: pipelineId, stageProbabilitiesEnabled: true }
    findOneWithDecryptionMock.mockResolvedValueOnce(deal).mockResolvedValueOnce(stage)
      .mockResolvedValueOnce(stage).mockResolvedValueOnce(pipeline)
      .mockResolvedValueOnce(deal).mockResolvedValueOnce(stage)
      .mockResolvedValueOnce(stage).mockResolvedValueOnce(pipeline)
      .mockResolvedValueOnce({ ...deal, ...input, status: 'lost', pipelineStageId: STAGE_ID })
    const dictionary = { id: WIN_STAGE_ID, key: 'sales.deal_loss_reason', organizationId: 'org-1' }
    runMock.mockImplementation(async ({ path, method }: { path: string; method: string }) => ({
      success: true,
      data: method === 'PUT' ? { ok: true } : {
        items: path === '/dictionaries' ? [dictionary] : [{ id: reasonId, value: 'no_budget', label: 'No budget' }],
        total: 1, hasMore: false,
      },
    }))
    const ctx = makeMutationCtx({ userFeatures: ['customers.deals.manage', 'dictionaries.view'] })
    const preview = await tool.loadBeforeRecord!(input, ctx as never)
    expect(preview?.after).toMatchObject({
      closureOutcome: 'lost', lossReasonId: reasonId, lossNotes: 'Budget frozen', pipelineStageId: STAGE_ID,
    })
    expect(preview?.display?.after?.lossReasonId).toBe('No budget')
    expect(runMock.mock.calls.every(([request]) => request.method === 'GET')).toBe(true)
    expect(preview?.before.probability).toBeNull()
    expect(preview?.after?.probability).toBe(0)
    expect(preview?.display?.after?.probability).toBe('0%')
    await tool.handler(input, {
      ...ctx, approvedPendingActionId: 'approved', expectedRecordVersions: { [DEAL_ID]: preview?.recordVersion },
    } as never)
    expect(runMock).toHaveBeenLastCalledWith({
      method: 'PUT', path: '/customers/deals', expectedUpdatedAt: version,
      query: { expectedDealStageVersion: preview?.recordVersion?.slice(version.length + 1) },
      body: { id: DEAL_ID, tenantId: deal.tenantId, organizationId: deal.organizationId,
        status: 'lost', closureOutcome: 'lost', lossReasonId: reasonId, lossNotes: 'Budget frozen', pipelineStageId: STAGE_ID },
    })
  })

  it('refuses loss metadata on a win and a generic reopen without sales.reopen', async () => {
    const deal = { id: DEAL_ID, tenantId: 'tenant-1', organizationId: 'org-1', status: 'lost', closureOutcome: 'lost' }
    findOneWithDecryptionMock.mockResolvedValue(deal)
    const ctx = makeMutationCtx()
    await expect(tool.handler({ dealId: DEAL_ID, toStage: 'win', lossNotes: 'Discarded' }, ctx as never)).rejects.toThrow(/lost outcome/)
    await expect(tool.handler({ dealId: DEAL_ID, toStage: 'open' }, ctx as never)).rejects.toThrow(/sales.reopen/)
    expect(runMock).not.toHaveBeenCalled()
  })

  it('rejects a missing or conflicting outcome on a canonical terminal stage', async () => {
    const deal = { id: DEAL_ID, tenantId: 'tenant-1', organizationId: 'org-1', status: 'open' }
    const stage = { id: STAGE_ID, label: 'Closed Lost' }
    const ctx = makeMutationCtx()
    const raw = { dealId: DEAL_ID, toPipelineStageId: STAGE_ID }
    findOneWithDecryptionMock.mockResolvedValueOnce(deal).mockResolvedValueOnce(stage)
      .mockResolvedValueOnce(deal).mockResolvedValueOnce(stage)
    await expect(tool.loadBeforeRecord!(raw, ctx as never)).rejects.toThrow(/closureOutcome/)
    await expect(tool.handler({ ...raw, closureOutcome: 'won' }, ctx as never)).rejects.toThrow(/closureOutcome/)
    expect(runMock).not.toHaveBeenCalled()
  })

  it.each([
    ['current nonterminal stage', STAGE_ID, 'Prospect'],
    ['new nonterminal stage', null, 'Negotiation'],
    ['current terminal stage that would be replaced by a different canonical stage', STAGE_ID, 'Closed Won'],
  ])('refuses a win on a %s in both preview and execution', async (_scenario, pipelineStageId, label) => {
    const pipelineId = 'c1b2c3d4-e5f6-4f01-8f02-0123456789ab'
    const deal = {
      id: DEAL_ID, tenantId: 'tenant-1', organizationId: 'org-1', status: 'open', pipelineId, pipelineStageId,
    }
    const stage = { id: STAGE_ID, label, pipelineId }
    const input = { dealId: DEAL_ID, toPipelineStageId: STAGE_ID, closureOutcome: 'won' }
    findOneWithDecryptionMock.mockResolvedValueOnce(deal).mockResolvedValueOnce(stage)
      .mockResolvedValueOnce(deal).mockResolvedValueOnce(stage)
    findWithDecryptionMock.mockResolvedValue([{ id: WIN_STAGE_ID, pipelineId, label: 'Won', order: 7 }, stage])
    const ctx = makeMutationCtx()
    await expect(tool.loadBeforeRecord!(input, ctx as never)).rejects.toThrow(/closureOutcome/)
    await expect(tool.handler(input, ctx as never)).rejects.toThrow(/closureOutcome/)
    expect(runMock).not.toHaveBeenCalled()
  })

  it('will not use a loss reason belonging to a different organization', async () => {
    findOneWithDecryptionMock.mockResolvedValue({
      id: DEAL_ID, tenantId: 'tenant-1', organizationId: 'org-1', status: 'open',
    })
    runMock.mockResolvedValue({ success: true, data: { items: [
      { id: WIN_STAGE_ID, key: 'sales.deal_loss_reason', organizationId: 'org-2' },
    ] } })
    const ctx = makeMutationCtx({ userFeatures: ['customers.deals.manage', 'dictionaries.view'] })
    await expect(tool.loadBeforeRecord!({ dealId: DEAL_ID, toStage: 'lost', lossReasonId: STAGE_ID }, ctx as never))
      .rejects.toThrow(/configured reason/)
    expect(runMock).toHaveBeenCalledTimes(1)
  })

  it('uses the same tenant canonical spelling in preview and API mutation', async () => {
    const deal = { id: DEAL_ID, tenantId: 'tenant-1', organizationId: 'org-1', status: 'open', updatedAt: new Date() }
    findOneWithDecryptionMock.mockResolvedValue(deal)
    findWithDecryptionMock.mockResolvedValue([])
    runMock.mockResolvedValue({ success: true, statusCode: 200, data: { ok: true } })
    const ctx = makeMutationCtx()
    const vocabulary = { won: ['accepted'], lost: ['declined'], closed: ['archived'] }
    ctx.container.resolve = jest.fn((name: string) => {
      if (name === 'moduleConfigService') return { getRecord: async () => ({ source: 'tenant', tenantId: 'tenant-1', value: vocabulary }) }
      if (name === 'em') return ctx.em
      throw new Error('[internal] Unexpected service')
    })
    const toolCtx = ctx as unknown as import('../../ai-tools/types').CustomersToolContext
    const before = await tool.loadBeforeRecord!({ dealId: DEAL_ID, toStage: 'won' }, toolCtx)
    await tool.handler({ dealId: DEAL_ID, toStage: 'won' }, toolCtx)
    expect(before?.after?.status).toBe('accepted')
    expect(before?.after?.closureOutcome).toBe('won')
    expect(runMock.mock.calls[0]![0].body.status).toBe('accepted')
  })

  it('refuses an approved action without the captured record version', async () => {
    findOneWithDecryptionMock.mockResolvedValue({
      id: DEAL_ID, tenantId: 'tenant-1', organizationId: 'org-1', status: 'open', updatedAt: new Date(),
    })
    await expect(tool.handler({ dealId: DEAL_ID, toStage: 'won' }, {
      ...makeMutationCtx(), approvedPendingActionId: 'approved', expectedRecordVersions: {},
    } as never)).rejects.toMatchObject({ status: 412, body: { code: 'stale_version' } })
    expect(runMock).not.toHaveBeenCalled()
  })

  it.each(['hidden', 'masked'] as const)('refuses a stage move when its probability change is %s', async (level) => {
    const { fieldHook, queryHook } = createRecordAccessFixture({ fieldLevels: { 'customers:customer_deal': { probability: level } } })
    const ctx = makeMutationCtx()
    const resolve = ctx.container.resolve
    ctx.container.resolve = jest.fn((name: string) => {
      if (name === 'accessScopeFieldHook') return fieldHook
      if (name === 'accessScopeQueryHook') return queryHook
      return resolve(name)
    })
    const stage = { id: STAGE_ID, label: 'Negotiation', pipelineId: 'sales', defaultProbability: 70 }
    findOneWithDecryptionMock.mockResolvedValueOnce({
      id: DEAL_ID, tenantId: 'tenant-1', organizationId: 'org-1', status: 'open', probability: 20,
    }).mockResolvedValueOnce(stage).mockResolvedValueOnce(stage).mockResolvedValueOnce({ stageProbabilitiesEnabled: true })
    await expect(tool.loadBeforeRecord!({ dealId: DEAL_ID, toPipelineStageId: STAGE_ID }, ctx as never))
      .rejects.toMatchObject({ status: 403 })
    expect(runMock).not.toHaveBeenCalled()
  })

  it.each(['id', 'label', 'default probability', 'pipeline setting'])(
    'rejects raw MCP approval if the resolved terminal stage %s changes without a deal edit',
    async (change) => {
      const { checkRecordVersion } = await import('@open-mercato/ai-assistant/modules/ai_assistant/lib/pending-action-recheck')
      const pipelineId = 'c1b2c3d4-e5f6-4f01-8f02-0123456789ab'
      const deal = {
        id: DEAL_ID, tenantId: 'tenant-1', organizationId: 'org-1', status: 'open', pipelineId,
        pipelineStageId: STAGE_ID, probability: 35, updatedAt: new Date('2026-04-18T12:00:00Z'),
      }
      const stage = { id: WIN_STAGE_ID, pipelineId, label: 'Won', order: 7, defaultProbability: 100 }
      const pipeline = { id: pipelineId, stageProbabilitiesEnabled: true }
      findWithDecryptionMock.mockResolvedValue([stage])
      findOneWithDecryptionMock.mockImplementation(async (_em: unknown, entity: unknown) => {
        if (entity === CustomerDeal) return deal
        if (entity === CustomerPipelineStage) return stage
        if (entity === CustomerPipeline) return pipeline
        throw new Error('[internal] Unexpected stage lookup')
      })
      const ctx = makeMutationCtx()
      const normalizedInput = { dealId: DEAL_ID, toStage: 'won' }
      const preview = await tool.loadBeforeRecord!(normalizedInput, ctx as never)
      expect(preview?.before.probability).toBe(35)
      expect(preview?.after?.probability).toBe(100)
      expect(preview?.display?.before?.probability).toBe('35%')
      expect(preview?.display?.after?.probability).toBe('100%')
      const action = {
        channel: 'mcp', agentId: 'ai_assistant.raw_tool', normalizedInput, targetRecordId: DEAL_ID,
        recordVersion: preview?.recordVersion, records: null,
      } as unknown as import('@open-mercato/ai-assistant/modules/ai_assistant/data/entities').AiPendingAction
      const recheck = () => checkRecordVersion(
        action, tool as unknown as import('@open-mercato/ai-assistant/modules/ai_assistant/lib/types').AiToolDefinition,
        { tenantId: 'tenant-1', organizationId: 'org-1', userId: 'user-1', container: ctx.container, userFeatures: ctx.userFeatures, isSuperAdmin: false },
      )
      await expect(recheck()).resolves.toMatchObject({ ok: true })
      if (change === 'id') stage.id = 'b1b2c3d4-e5f6-4f01-8f02-0123456789ab'
      if (change === 'label') stage.label = 'Closed Won'
      if (change === 'default probability') stage.defaultProbability = 90
      if (change === 'pipeline setting') pipeline.stageProbabilitiesEnabled = false
      await expect(recheck()).resolves.toMatchObject({ ok: false, status: 412, code: 'stale_version' })
      await expect(tool.handler(normalizedInput, {
        ...ctx, approvedPendingActionId: 'approved', expectedRecordVersions: { [DEAL_ID]: preview?.recordVersion },
      } as never)).rejects.toMatchObject({ status: 412 })
      expect(runMock).not.toHaveBeenCalled()
    },
  )

  it('rejects confirmation when vocabulary semantics change after the approval preview', async () => {
    const { checkRecordVersion } = await import('@open-mercato/ai-assistant/modules/ai_assistant/lib/pending-action-recheck')
    findOneWithDecryptionMock.mockResolvedValue({ id: DEAL_ID, tenantId: 'tenant-1', organizationId: 'org-1', status: 'open', updatedAt: new Date('2026-10-18T00:00:00Z') })
    findWithDecryptionMock.mockResolvedValue([])
    const ctx = makeMutationCtx()
    let vocabulary = { won: ['signed'], lost: ['declined'], closed: ['finished'] }
    ctx.container.resolve = jest.fn((name: string) => {
      if (name === 'moduleConfigService') return { getRecord: async () => ({ source: 'tenant', tenantId: 'tenant-1', value: vocabulary }) }
      if (name === 'em') return ctx.em
      throw new Error('[internal] Unexpected service')
    })
    const toolCtx = ctx as unknown as import('../../ai-tools/types').CustomersToolContext
    const normalizedInput = { dealId: DEAL_ID, toStage: 'signed' }
    const preview = await tool.loadBeforeRecord!(normalizedInput, toolCtx)
    expect(preview?.after?.closureOutcome).toBe('won')
    vocabulary = { won: ['accepted'], lost: ['signed'], closed: ['finished'] }
    const action = { normalizedInput, recordVersion: preview?.recordVersion, records: null } as unknown as import('@open-mercato/ai-assistant/modules/ai_assistant/data/entities').AiPendingAction
    const result = await checkRecordVersion(
      action,
      tool as unknown as import('@open-mercato/ai-assistant/modules/ai_assistant/lib/types').AiToolDefinition,
      { tenantId: 'tenant-1', organizationId: 'org-1', userId: 'user-1', container: ctx.container, userFeatures: ['customers.deals.manage'], isSuperAdmin: false },
    )
    expect(result).toMatchObject({ ok: false, status: 412, code: 'stale_version' })
    expect(runMock).not.toHaveBeenCalled()
  })

  it('throws without calling the runner when the deal is outside the caller scope', async () => {
    findOneWithDecryptionMock.mockResolvedValue(null)
    const ctx = makeMutationCtx()
    await expect(
      tool.handler({ dealId: DEAL_ID, toStage: 'won' }, ctx as any),
    ).rejects.toThrow(/not accessible/)
    expect(runMock).not.toHaveBeenCalled()
  })

  it('throws when the pipeline stage id is unknown', async () => {
    findOneWithDecryptionMock
      .mockResolvedValueOnce({
        id: DEAL_ID,
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        status: 'open',
        pipelineStage: null,
        pipelineStageId: null,
        updatedAt: new Date(),
      })
      .mockResolvedValueOnce(null)
    const ctx = makeMutationCtx()
    await expect(
      tool.handler({ dealId: DEAL_ID, toPipelineStageId: STAGE_ID }, ctx as any),
    ).rejects.toThrow(/Pipeline stage/)
    expect(runMock).not.toHaveBeenCalled()
  })

  it('bubbles a clean error when the API runner returns success=false', async () => {
    findOneWithDecryptionMock.mockResolvedValueOnce({
      id: DEAL_ID,
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      status: 'open',
      pipelineStage: null,
      pipelineStageId: null,
      updatedAt: new Date(),
    })
    runMock.mockResolvedValue({
      success: false,
      statusCode: 412,
      error: 'stale_version',
    })
    const ctx = makeMutationCtx()
    await expect(
      tool.handler({ dealId: DEAL_ID, toStage: 'won' }, ctx as any),
    ).rejects.toThrow(/stale_version/)
  })
})
