import type { EntityManager } from '@mikro-orm/postgresql'
import {
  buildCustomerDocumentQuoteViewErasureBatchStatement,
  buildViewerPersonQuoteViewErasureBatchStatement,
  eraseQuoteViewsForCustomer,
} from '../quoteViewErasure'
import { createSalesQuoteViewRetentionProvider } from '../quoteViewRetentionPolicy'
import { createCapturingKysely, normalizeSql } from './helpers/capturingKysely'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ENTITY_ID = '55555555-5555-4555-8555-555555555555'
const PROFILE_ID = '77777777-7777-4777-8777-777777777777'

describe('customer quote view erasure', () => {
  test('starts from the customer documents within the tenant and joins visits on the scoped document indexes', () => {
    const { db } = createCapturingKysely()
    const compiled = buildCustomerDocumentQuoteViewErasureBatchStatement({
      tenantId: TENANT_ID,
      customerEntityId: ENTITY_ID,
      personProfileId: PROFILE_ID,
    }).compile(db)
    const text = normalizeSql(compiled.sql)
    expect(text).toContain('from sales_quotes as q where q.tenant_id = $')
    expect(text).toContain('from sales_orders as o where o.tenant_id = $')
    expect(text).toContain('"q"."customer_contact_id" = $')
    expect(text).toContain('"o"."customer_contact_id" = $')
    expect(text).toContain('v.tenant_id = $')
    expect(text).toContain('and v.organization_id = doc.organization_id and v.quote_id = doc.id')
    expect(text).toContain("and v.order_id is not null and v.order_id = doc.id where doc.kind = 'order'")
    expect(text).toContain('order by matched.id limit $')
    expect(text).toContain('delete from sales_quote_views as target where target.tenant_id = $')
    expect(text).not.toContain('viewer_person_entity_id')
    expect(text).not.toContain('skip locked')
    expect(compiled.parameters).toEqual(expect.arrayContaining([TENANT_ID, ENTITY_ID, PROFILE_ID]))
  })

  test('a company erasure does not match by contact', () => {
    const { db } = createCapturingKysely()
    const compiled = buildCustomerDocumentQuoteViewErasureBatchStatement({ tenantId: TENANT_ID, customerEntityId: ENTITY_ID }).compile(db)
    expect(compiled.sql).not.toContain('customer_contact_id')
  })

  test('erases the viewer person visits in a separate statement on the tenant and viewer predicates', () => {
    const { db } = createCapturingKysely()
    const compiled = buildViewerPersonQuoteViewErasureBatchStatement({
      tenantId: TENANT_ID,
      customerEntityId: ENTITY_ID,
      personProfileId: PROFILE_ID,
    }).compile(db)
    const text = normalizeSql(compiled.sql)
    expect(text).toContain('where v.tenant_id = $1::uuid and v.viewer_person_entity_id = $2::uuid')
    expect(text).not.toContain('sales_quotes')
    expect(text).not.toContain('sales_orders')
    expect(compiled.parameters).toEqual(expect.arrayContaining([TENANT_ID, ENTITY_ID]))
    expect(compiled.parameters).not.toContain(PROFILE_ID)
  })

  test('loops each statement until a partial batch and sums the deleted rows', async () => {
    const documentCounts = [2, 2, 1]
    const viewerCounts = [2, 0]
    const { em, queries } = createCapturingKysely((query) => {
      const counts = query.sql.includes('customer_documents') ? documentCounts : viewerCounts
      return [{ count: counts.shift() ?? 0 }]
    })
    const total = await eraseQuoteViewsForCustomer(
      em as unknown as EntityManager,
      { tenantId: TENANT_ID, customerEntityId: ENTITY_ID },
      { batchSize: 2 },
    )
    expect(total).toBe(7)
    expect(queries).toHaveLength(5)
    expect(queries.slice(0, 3).every((query) => query.sql.includes('customer_documents'))).toBe(true)
    expect(queries.slice(3).every((query) => query.sql.includes('viewer_person_entity_id'))).toBe(true)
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
