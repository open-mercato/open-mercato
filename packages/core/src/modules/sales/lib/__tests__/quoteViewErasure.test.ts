import type { EntityManager } from '@mikro-orm/postgresql'
import { buildCustomerQuoteViewErasureBatchStatement, eraseQuoteViewsForCustomer } from '../quoteViewErasure'
import { createSalesQuoteViewRetentionProvider } from '../quoteViewRetentionPolicy'
import { createCapturingKysely } from './helpers/capturingKysely'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ENTITY_ID = '55555555-5555-4555-8555-555555555555'
const PROFILE_ID = '77777777-7777-4777-8777-777777777777'

describe('customer quote view erasure', () => {
  test('matches the viewer person and documents of the customer within the tenant, without skipping locked rows', () => {
    const { db } = createCapturingKysely()
    const compiled = buildCustomerQuoteViewErasureBatchStatement({
      tenantId: TENANT_ID,
      customerEntityId: ENTITY_ID,
      personProfileId: PROFILE_ID,
    }).compile(db)
    const text = compiled.sql.replace(/\s+/g, ' ')
    expect(text).toContain('v.viewer_person_entity_id = $')
    expect(text).toContain('q.tenant_id = v.tenant_id and q.organization_id = v.organization_id')
    expect(text).toContain('o.tenant_id = v.tenant_id and o.organization_id = v.organization_id')
    expect(text).toContain('"q"."customer_contact_id" = $')
    expect(text).not.toContain('skip locked')
    expect(compiled.parameters).toEqual(expect.arrayContaining([TENANT_ID, ENTITY_ID, PROFILE_ID]))
  })

  test('a company erasure does not match by contact', () => {
    const { db } = createCapturingKysely()
    const compiled = buildCustomerQuoteViewErasureBatchStatement({ tenantId: TENANT_ID, customerEntityId: ENTITY_ID }).compile(db)
    expect(compiled.sql).not.toContain('customer_contact_id')
  })

  test('loops until a partial batch and sums the deleted rows', async () => {
    const counts = [2, 2, 1]
    const { em, queries } = createCapturingKysely(() => [{ count: counts.shift() ?? 0 }])
    const total = await eraseQuoteViewsForCustomer(
      em as unknown as EntityManager,
      { tenantId: TENANT_ID, customerEntityId: ENTITY_ID },
      { batchSize: 2 },
    )
    expect(total).toBe(5)
    expect(queries).toHaveLength(3)
  })
})

describe('database usage retention provider', () => {
  test('describes the quote view policy with the default and the allowed range', async () => {
    const provider = createSalesQuoteViewRetentionProvider()
    expect(provider.moduleId).toBe('sales')
    expect(await provider.resolvePolicy({ canonicalEntityId: 'sales.SalesOrder' })).toBeNull()
    const policy = await provider.resolvePolicy({ canonicalEntityId: 'sales.SalesQuoteView' })
    expect(policy).toMatchObject({
      status: 'active',
      triggerKind: 'scheduled_worker',
      summaryKey: 'sales.databaseUsage.quoteViews.summary',
      effectiveRules: [{ valueParams: { days: 180, min: 30, max: 1095 } }],
    })
  })
})
