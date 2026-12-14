import { registerResponseEnrichers } from '../enricher-registry'
import {
  ORGANIZATION_ENRICHER_CONCURRENCY,
  applyOrganizationScopedEnrichers,
  createEnricherRecordScope,
} from '../enricher-scope'
import type { EnricherContext } from '../response-enricher'

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationCount = 9
const organizationIds = Array.from({ length: organizationCount }, (_, index) => `org-${index}`)

function buildScope() {
  return createEnricherRecordScope({
    id: { property: 'id', column: 'id' },
    organization: { property: 'organizationId', column: 'organization_id' },
    tenant: { property: 'tenantId', column: 'tenant_id' },
    tenantId,
    organizationIds: null,
    allOrganizations: true,
  })
}

function buildContext(organizationId: string): EnricherContext {
  return { organizationId, tenantId, userId: 'user-1', em: {}, container: {}, userFeatures: ['example.view'] }
}

describe('applyOrganizationScopedEnrichers concurrency', () => {
  let inFlight = 0
  let peak = 0

  beforeEach(() => {
    inFlight = 0
    peak = 0
    registerResponseEnrichers([{
      moduleId: 'example',
      enrichers: [
        {
          id: 'example.low',
          targetEntity: 'example.todo',
          priority: 1,
          async enrichOne(record) { return record },
          async enrichMany(records: Record<string, unknown>[], context: EnricherContext) {
            inFlight += 1
            peak = Math.max(peak, inFlight)
            await new Promise((resolve) => setTimeout(resolve, 5))
            inFlight -= 1
            return records.map((record) => ({ ...record, _low: context.organizationId }))
          },
        },
        {
          id: 'example.high',
          targetEntity: 'example.todo',
          priority: 10,
          async enrichOne(record) { return record },
          async enrichMany(records: Record<string, unknown>[], context: EnricherContext) {
            return records.map((record) => ({ ...record, _high: context.organizationId }))
          },
        },
      ],
    }])
  })

  afterAll(() => {
    registerResponseEnrichers([])
  })

  it('bounds per-organization batches and preserves item and _meta order', async () => {
    const rows = organizationIds.flatMap((organizationId, index) => [
      { id: `a-${index}`, organization_id: organizationId, tenant_id: tenantId },
      { id: `b-${index}`, organization_id: organizationIds[organizationCount - 1 - index], tenant_id: tenantId },
    ])
    const scope = buildScope()
    scope.associate(rows, scope.capture(rows))
    const resolveContext = jest.fn(async (organizationId: string) => buildContext(organizationId))

    const result = await applyOrganizationScopedEnrichers(rows, 'example.todo', scope, resolveContext)

    expect(resolveContext).toHaveBeenCalledTimes(organizationCount)
    expect(peak).toBeGreaterThan(1)
    expect(peak).toBeLessThanOrEqual(ORGANIZATION_ENRICHER_CONCURRENCY)
    expect(result.items.map((item) => item.id)).toEqual(rows.map((row) => row.id))
    result.items.forEach((item, index) => {
      expect(item._low).toBe(rows[index].organization_id)
      expect(item._high).toBe(rows[index].organization_id)
    })
    expect(result._meta.enrichedBy).toEqual(['example.high', 'example.low'])
  })

  it('leaves records of organizations without a context unenriched', async () => {
    const rows = organizationIds.map((organizationId, index) => ({ id: `r-${index}`, organization_id: organizationId, tenant_id: tenantId }))
    const scope = buildScope()
    scope.associate(rows, scope.capture(rows))

    const result = await applyOrganizationScopedEnrichers(rows, 'example.todo', scope, async (organizationId) =>
      organizationId === 'org-3' ? null : buildContext(organizationId),
    )

    expect(result.items[3]).toEqual(rows[3])
    expect(result.items[4]._low).toBe('org-4')
  })
})
