import aiTools, {
  DATABASE_USAGE_TOOL_REQUIRED_FEATURES,
  getEntityInputSchema,
  listEntitiesInputSchema,
} from '../ai-tools'
import { authorizeDatabaseUsageToolContext } from '../lib/toolAuthorization'
import { DatabaseUsageUnavailableError } from '../lib/snapshotService'
import type { McpToolContext } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/types'

jest.mock('../lib/toolAuthorization', () => ({
  authorizeDatabaseUsageToolContext: jest.fn(),
}))

const mockedAuthorize = authorizeDatabaseUsageToolContext as jest.MockedFunction<
  typeof authorizeDatabaseUsageToolContext
>

const coverage = {
  status: 'complete',
  enabledModuleCount: 1,
  attributedEntityCount: 1,
  physicalNodeCount: 1,
  physicalNodeCap: 2000,
  truncatedAtCap: false,
  missingRelationCount: 0,
  ambiguousOwnershipCount: 0,
  unsupportedRelationCount: 0,
  unknownEstimateCount: 0,
  rollingOwnershipFallback: false,
}

const entity = {
  id: 'ent_aaaaaaaaaaaaaaaaaaaaaaaa',
  canonicalId: 'audit_logs.AccessLog',
  entityName: 'audit_logs.AccessLog',
  displayLabel: 'Access log',
  moduleId: 'audit_logs',
  moduleLabel: 'Audit logs',
  ownerClaims: ['audit_logs'],
  aliases: [],
  schemaName: 'public',
  tableName: 'access_logs',
  qualifiedName: 'public.access_logs',
  oid: 1,
  isPartitioned: false,
  partitionCount: 0,
  tableBytes: '100',
  indexBytes: '50',
  totalBytes: '150',
  estimatedRows: '10',
  estimateQuality: 'live_stats',
  missingRelation: false,
  source: 'package',
}

const overview = {
  collectedAt: '2026-12-02T00:00:00.000Z',
  freshness: 'fresh',
  ageSeconds: 1,
  metric: 'size',
  databaseBytes: '1000',
  trackedBytes: '150',
  trackedEstimatedRows: '10',
  trackedEstimateQuality: 'live_stats',
  coverage,
  modules: [{ id: 'audit_logs', label: 'Audit logs', entityCount: 1, totalBytes: '150', estimatedRows: '10', estimateQuality: 'live_stats' }],
  treemap: { metric: 'size', measuredTotal: '150', maxTiles: 60, tiles: [] },
  pagination: { page: 1, pageSize: 25, total: 1, totalPages: 1 },
  items: [{ ...entity, sharePercent: 100 }],
}

function createService() {
  return {
    getOverview: jest.fn(async () => overview),
    getEntityDetail: jest.fn(async (id: string) =>
      id === entity.id
        ? { collectedAt: overview.collectedAt, freshness: 'fresh', ageSeconds: 1, coverage, entity, retention: { status: 'active' } }
        : null,
    ),
    refresh: jest.fn(),
  }
}

function allow(service: ReturnType<typeof createService>) {
  mockedAuthorize.mockResolvedValue({
    ok: true,
    auth: { sub: 'api_key:k1', tenantId: 't1', orgId: null },
    ownerTenantId: 't1',
    container: { resolve: jest.fn(() => service) } as never,
    principalKind: 'api_key',
  })
}

function findTool(name: string) {
  const tool = aiTools.find((candidate) => candidate.name === name)
  if (!tool) throw new Error(`[internal] missing tool ${name}`)
  return tool
}

const ctx = { tenantId: 't1', organizationId: null, userId: 'u1', container: {}, userFeatures: [], isSuperAdmin: false } as unknown as McpToolContext

describe('database_usage ai-tools', () => {
  beforeEach(() => jest.clearAllMocks())

  it('registers three read-only tools gated by view + automation', () => {
    expect(aiTools.map((tool) => tool.name).sort()).toEqual([
      'database_usage.get_entity',
      'database_usage.get_summary',
      'database_usage.list_entities',
    ])
    for (const tool of aiTools) {
      expect(tool.isMutation).toBe(false)
      expect(tool.requiredFeatures).toEqual(['database_usage.view', 'database_usage.automation'])
    }
    expect(DATABASE_USAGE_TOOL_REQUIRED_FEATURES).toEqual(['database_usage.view', 'database_usage.automation'])
  })

  it('bounds list input and validates entity ids', () => {
    expect(listEntitiesInputSchema.safeParse({ pageSize: 101 }).success).toBe(false)
    expect(listEntitiesInputSchema.parse({}).pageSize).toBe(25)
    expect(getEntityInputSchema.safeParse({ id: 'public.users;DROP' }).success).toBe(false)
  })

  it('denies without touching the service when authorization fails', async () => {
    mockedAuthorize.mockResolvedValue({ ok: false, status: 403, reason: 'forbidden' })
    const result = await findTool('database_usage.list_entities').handler({}, ctx)
    expect(result).toEqual(expect.objectContaining({ code: 'FORBIDDEN' }))
  })

  it('reports a disabled module as NOT_FOUND', async () => {
    mockedAuthorize.mockResolvedValue({ ok: false, status: 404, reason: 'disabled' })
    const result = await findTool('database_usage.get_summary').handler({}, ctx)
    expect(result).toEqual(expect.objectContaining({ code: 'NOT_FOUND' }))
  })

  it('returns a summary without the treemap and never refreshes', async () => {
    const service = createService()
    allow(service)
    const result = (await findTool('database_usage.get_summary').handler({}, ctx)) as Record<string, unknown>
    expect(result.databaseBytes).toBe('1000')
    expect(result).not.toHaveProperty('treemap')
    expect(result).not.toHaveProperty('items')
    expect(service.refresh).not.toHaveBeenCalled()
    expect(mockedAuthorize).toHaveBeenCalledWith(ctx, ['database_usage.view'])
  })

  it('lists compact entity rows with the requested filters', async () => {
    const service = createService()
    allow(service)
    const result = (await findTool('database_usage.list_entities').handler(
      { metric: 'records', q: 'access', module: 'audit_logs', page: 1, pageSize: 10 },
      ctx,
    )) as { items: Array<Record<string, unknown>> }
    expect(service.getOverview).toHaveBeenCalledWith({ metric: 'records', q: 'access', module: 'audit_logs', page: 1, pageSize: 10 })
    expect(result.items[0]).toEqual(expect.objectContaining({ id: entity.id, totalBytes: '150', sharePercent: 100 }))
    expect(result.items[0]).not.toHaveProperty('ownerClaims')
    expect(service.refresh).not.toHaveBeenCalled()
  })

  it('returns entity detail with retention or NOT_FOUND', async () => {
    const service = createService()
    allow(service)
    const detail = (await findTool('database_usage.get_entity').handler({ id: entity.id }, ctx)) as Record<string, unknown>
    expect(detail.retention).toEqual({ status: 'active' })
    const missing = await findTool('database_usage.get_entity').handler({ id: 'ent_bbbbbbbbbbbbbbbbbbbbbbbb' }, ctx)
    expect(missing).toEqual(expect.objectContaining({ code: 'NOT_FOUND' }))
  })

  it('maps snapshot failures to UNAVAILABLE', async () => {
    const service = createService()
    service.getOverview.mockRejectedValue(new DatabaseUsageUnavailableError())
    allow(service)
    const result = await findTool('database_usage.get_summary').handler({}, ctx)
    expect(result).toEqual(expect.objectContaining({ code: 'UNAVAILABLE' }))
  })
})
