/** @jest-environment node */

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn().mockResolvedValue({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

jest.mock('@open-mercato/core/generated/entities.ids.generated', () => ({
  E: {
    sales: {
      sales_order: 'sales:sales_order',
      sales_quote: 'sales:sales_quote',
      sales_document_address: 'sales:sales_document_address',
    },
  },
}))

const mockRecalculateOrderTotalsForDisplay = jest.fn()

jest.mock('../../commands/returns', () => ({
  recalculateOrderTotalsForDisplay: (...args: unknown[]) => mockRecalculateOrderTotalsForDisplay(...args),
}))

import { MAX_IDS_PER_REQUEST } from '@open-mercato/shared/lib/crud/ids'
import { buildDocumentCrudOptions } from '../documents/factory'
import { SalesOrder, SalesQuote } from '../../data/entities'
import { E } from '#generated/entities.ids.generated'
import { getEnrichersForEntity, registerResponseEnrichers } from '@open-mercato/shared/lib/crud/enricher-registry'
import type { ResponseEnricher } from '@open-mercato/shared/lib/crud/response-enricher'

describe('buildDocumentCrudOptions', () => {
  describe('document number update input', () => {
    it.each(['order', 'quote'] as const)('passes an unchanged %s number to the scoped command', async (kind) => {
      const options = buildDocumentCrudOptions({
        kind,
        entity: kind === 'order' ? SalesOrder : SalesQuote,
        entityId: kind === 'order' ? E.sales.sales_order : E.sales.sales_quote,
        numberField: kind === 'order' ? 'orderNumber' : 'quoteNumber',
        createCommandId: 'sales.' + kind + 's.create',
        updateCommandId: 'sales.' + kind + 's.update',
        deleteCommandId: 'sales.' + kind + 's.delete',
        manageFeature: 'sales.' + kind + 's.manage',
        viewFeature: 'sales.' + kind + 's.view',
      })
      const numberField = kind === 'order' ? 'orderNumber' : 'quoteNumber'
      const raw = { id: '11111111-1111-4111-8111-111111111111', [numberField]: 'DOC-1' }
      const ctx = {
        auth: { sub: 'user-1', tenantId: '22222222-2222-4222-8222-222222222222', orgId: '33333333-3333-4333-8333-333333333333' },
        selectedOrganizationId: '33333333-3333-4333-8333-333333333333',
        container: { resolve: () => undefined },
      }
      const input = await options.actions.update.mapInput({ raw, ctx } as never)
      expect(input).toEqual(expect.objectContaining(raw))
      expect(options.actions.update.commandId).toBe('sales.' + kind + 's.update')
    })
  })

  describe('buildFilters', () => {
    const orderBinding = {
      kind: 'order' as const,
      entity: SalesOrder,
      entityId: E.sales.sales_order,
      numberField: 'orderNumber' as const,
      createCommandId: 'sales.orders.create',
      updateCommandId: 'sales.orders.update',
      deleteCommandId: 'sales.orders.delete',
      manageFeature: 'sales.orders.manage',
      viewFeature: 'sales.orders.view',
    }

    const quoteBinding = {
      kind: 'quote' as const,
      entity: SalesQuote,
      entityId: E.sales.sales_quote,
      numberField: 'quoteNumber' as const,
      createCommandId: 'sales.quotes.create',
      updateCommandId: 'sales.quotes.update',
      deleteCommandId: 'sales.quotes.delete',
      manageFeature: 'sales.quotes.manage',
      viewFeature: 'sales.quotes.view',
    }

    it('bypasses the list cache for order number searches while tokens are indexed asynchronously', () => {
      const orders = buildDocumentCrudOptions(orderBinding)
      const quotes = buildDocumentCrudOptions(quoteBinding)

      expect(orders.list.cacheScope({ search: 'ORD-123' })).toBeNull()
      expect(orders.list.cacheScope({ search: '   ' })).toBeUndefined()
      expect(orders.list.cacheScope({})).toBeUndefined()
      expect(quotes.list.cacheScope({ search: 'QUO-456' })).toBeUndefined()
    })

    it('should filter orders by order_number when search is provided', async () => {
      const options = buildDocumentCrudOptions(orderBinding)
      const filters = await options.list.buildFilters({ search: 'ORD-123' })

      expect(filters).toEqual({
        order_number: { $ilike: '%ORD-123%' },
      })
    })

    it('should filter quotes by quote_number when search is provided', async () => {
      const options = buildDocumentCrudOptions(quoteBinding)
      const filters = await options.list.buildFilters({ search: 'QUO-456' })

      expect(filters).toEqual({
        quote_number: { $ilike: '%QUO-456%' },
      })
    })

    it('should escape percent signs in search term', async () => {
      const options = buildDocumentCrudOptions(orderBinding)
      const filters = await options.list.buildFilters({ search: '50%' })

      expect(filters).toEqual({
        order_number: { $ilike: '%50\\%%' },
      })
    })

    it('should trim whitespace from search term', async () => {
      const options = buildDocumentCrudOptions(orderBinding)
      const filters = await options.list.buildFilters({ search: '  ORD-123  ' })

      expect(filters).toEqual({
        order_number: { $ilike: '%ORD-123%' },
      })
    })

    it('should not add filter when search is empty', async () => {
      const options = buildDocumentCrudOptions(orderBinding)
      const filters = await options.list.buildFilters({ search: '' })

      expect(filters).toEqual({})
    })

    it('should not add filter when search is whitespace only', async () => {
      const options = buildDocumentCrudOptions(orderBinding)
      const filters = await options.list.buildFilters({ search: '   ' })

      expect(filters).toEqual({})
    })

    describe('channel filtering', () => {
      const channelA = '11111111-1111-4111-8111-111111111111'
      const channelB = '22222222-2222-4222-9222-222222222222'

      it('should filter by a single channel with $eq', async () => {
        const options = buildDocumentCrudOptions(orderBinding)
        const filters = await options.list.buildFilters({ channelId: channelA })

        expect(filters).toEqual({ channel_id: { $eq: channelA } })
      })

      it('should filter by several channels with $in', async () => {
        const options = buildDocumentCrudOptions(orderBinding)
        const filters = await options.list.buildFilters({ channelIds: `${channelA},${channelB}` })

        expect(filters).toEqual({ channel_id: { $in: [channelA, channelB] } })
      })

      it('should trim and dedupe channelIds entries', async () => {
        const options = buildDocumentCrudOptions(orderBinding)
        const filters = await options.list.buildFilters({ channelIds: ` ${channelA} , ${channelB},${channelA} ` })

        expect(filters).toEqual({ channel_id: { $in: [channelA, channelB] } })
      })

      it('should let the singular channelId win over channelIds', async () => {
        const options = buildDocumentCrudOptions(orderBinding)
        const filters = await options.list.buildFilters({
          channelId: channelA,
          channelIds: `${channelB}`,
        })

        expect(filters).toEqual({ channel_id: { $eq: channelA } })
      })

      it('should let the singular channelId win over channelIdsEmpty', async () => {
        const options = buildDocumentCrudOptions(orderBinding)
        const filters = await options.list.buildFilters({
          channelId: channelA,
          channelIdsEmpty: 'true',
        })

        expect(filters).toEqual({ channel_id: { $eq: channelA } })
      })

      it('should match unassigned documents when channelIdsEmpty is set', async () => {
        const options = buildDocumentCrudOptions(orderBinding)
        const filters = await options.list.buildFilters({ channelIdsEmpty: 'true' })

        expect(filters).toEqual({ channel_id: { $exists: false } })
      })

      it('should combine channelIds and channelIdsEmpty instead of dropping one', async () => {
        const options = buildDocumentCrudOptions(orderBinding)
        const filters = await options.list.buildFilters({
          channelIds: `${channelA},${channelB}`,
          channelIdsEmpty: 'true',
        })

        expect(filters).toEqual({
          $or: [
            { channel_id: { $in: [channelA, channelB] } },
            { channel_id: { $exists: false } },
          ],
        })
      })

      it('should not emit an $or when channelIdsEmpty accompanies an all-malformed channelIds', async () => {
        const options = buildDocumentCrudOptions(orderBinding)
        const filters = await options.list.buildFilters({
          channelIds: 'not-a-uuid',
          channelIdsEmpty: 'true',
        })

        expect(filters).toEqual({ channel_id: { $exists: false } })
      })

      it('should ignore channelIdsEmpty when it is not a truthy token', async () => {
        const options = buildDocumentCrudOptions(orderBinding)
        const filters = await options.list.buildFilters({ channelIdsEmpty: 'false' })

        expect(filters).toEqual({})
      })

      it('should drop malformed entries and keep the valid ones', async () => {
        const options = buildDocumentCrudOptions(orderBinding)
        const filters = await options.list.buildFilters({ channelIds: `not-a-uuid,${channelA},` })

        expect(filters).toEqual({ channel_id: { $in: [channelA] } })
      })

      it('should not filter at all when every channelIds entry is malformed', async () => {
        const options = buildDocumentCrudOptions(orderBinding)
        const filters = await options.list.buildFilters({ channelIds: 'not-a-uuid,also-not-a-uuid' })

        expect(filters).toEqual({})
      })

      it('should not filter when channelIds is empty', async () => {
        const options = buildDocumentCrudOptions(orderBinding)
        const filters = await options.list.buildFilters({ channelIds: '' })

        expect(filters).toEqual({})
      })

      it('should cap channelIds at the shared per-request id limit', async () => {
        const options = buildDocumentCrudOptions(orderBinding)
        const ids = Array.from(
          { length: MAX_IDS_PER_REQUEST + 50 },
          (_, index) => `${index.toString(16).padStart(8, '0')}-1111-4111-8111-111111111111`,
        )
        const filters = await options.list.buildFilters({ channelIds: ids.join(',') })

        const applied = (filters as { channel_id?: { $in?: string[] } }).channel_id?.$in
        expect(applied).toHaveLength(MAX_IDS_PER_REQUEST)
        expect(applied?.[0]).toBe(ids[0])
        expect(applied).not.toContain(ids[MAX_IDS_PER_REQUEST])
      })

      it('should apply the same channel filtering to quotes', async () => {
        const options = buildDocumentCrudOptions(quoteBinding)
        const filters = await options.list.buildFilters({ channelIds: `${channelA},${channelB}` })

        expect(filters).toEqual({ channel_id: { $in: [channelA, channelB] } })
      })
    })

    describe('tag filtering', () => {
      const tagA = '11111111-1111-4111-8111-111111111111'
      const tagB = '22222222-2222-4222-8222-222222222222'

      it.each([
        ['a malformed tag id', 'not-a-uuid'],
        ['a mixed valid and malformed list', `${tagA},not-a-uuid`],
        ['a malformed entry hidden behind whitespace', ` ${tagA} , 123 `],
      ])('should reject %s in the list query schema', (_label, tagIds) => {
        const options = buildDocumentCrudOptions(orderBinding)
        const result = options.list.schema.safeParse({ tagIds })

        expect(result.success).toBe(false)
      })

      it.each([
        ['an absent tagIds', {}],
        ['a valid but unknown tag id', { tagIds: tagA }],
        ['a valid comma-separated list', { tagIds: ` ${tagA} , ${tagB} ,` }],
        ['an empty tagIds', { tagIds: '' }],
      ])('should accept %s in the list query schema', (_label, query) => {
        const options = buildDocumentCrudOptions(orderBinding)

        expect(options.list.schema.safeParse(query).success).toBe(true)
      })

      it('should scope a valid tag list to the document kind', async () => {
        const options = buildDocumentCrudOptions(quoteBinding)
        const filters = await options.list.buildFilters({ tagIds: ` ${tagA} , ${tagB} ` })

        expect(filters).toEqual({
          'tag_assignments.tag_id': { $in: [tagA, tagB] },
          'tag_assignments.document_kind': { $eq: 'quote' },
        })
      })
    })
  })

  describe('enrichers', () => {
    const orderBinding = {
      kind: 'order' as const,
      entity: SalesOrder,
      entityId: E.sales.sales_order,
      numberField: 'orderNumber' as const,
      createCommandId: 'sales.orders.create',
      updateCommandId: 'sales.orders.update',
      deleteCommandId: 'sales.orders.delete',
      manageFeature: 'sales.orders.manage',
      viewFeature: 'sales.orders.view',
    }

    const quoteBinding = {
      kind: 'quote' as const,
      entity: SalesQuote,
      entityId: E.sales.sales_quote,
      numberField: 'quoteNumber' as const,
      createCommandId: 'sales.quotes.create',
      updateCommandId: 'sales.quotes.update',
      deleteCommandId: 'sales.quotes.delete',
      manageFeature: 'sales.quotes.manage',
      viewFeature: 'sales.quotes.view',
    }

    it('opts orders into the sales order enricher surface', () => {
      const options = buildDocumentCrudOptions(orderBinding)
      expect(options.enrichers).toEqual({ entityId: 'sales:sales_order' })
    })

    it('selects exact quote and order targets independently while retaining wildcard contributors', () => {
      const contribute = (id: string, targetEntity: string): ResponseEnricher<Record<string, unknown>> => ({
        id,
        targetEntity,
        enrichOne: async (record) => record,
        enrichMany: async (records) => records,
      })
      registerResponseEnrichers([{
        moduleId: 'sales_test',
        enrichers: [
          contribute('sales_test.quote', 'sales:sales_quote'),
          contribute('sales_test.order', 'sales:sales_order'),
          contribute('wms.order-stock', 'sales:sales_order'),
          contribute('sales_test.shared', '*'),
        ],
      }])
      try {
        const quoteOptions = buildDocumentCrudOptions(quoteBinding)
        const orderOptions = buildDocumentCrudOptions(orderBinding)
        expect(quoteOptions.enrichers).toEqual({ entityId: 'sales:sales_quote' })
        expect(getEnrichersForEntity(quoteOptions.enrichers.entityId).map(({ enricher }) => enricher.id)).toEqual([
          'sales_test.quote',
          'sales_test.shared',
        ])
        expect(getEnrichersForEntity(orderOptions.enrichers.entityId).map(({ enricher }) => enricher.id)).toEqual([
          'sales_test.order',
          'wms.order-stock',
          'sales_test.shared',
        ])
      } finally {
        registerResponseEnrichers([])
      }
    })
  })

  describe('list projection (#2233)', () => {
    const orderBinding = {
      kind: 'order' as const,
      entity: SalesOrder,
      entityId: E.sales.sales_order,
      numberField: 'orderNumber' as const,
      createCommandId: 'sales.orders.create',
      updateCommandId: 'sales.orders.update',
      deleteCommandId: 'sales.orders.delete',
      manageFeature: 'sales.orders.manage',
      viewFeature: 'sales.orders.view',
    }

    const detailOnlySnapshotColumns = [
      'billing_address_snapshot',
      'shipping_address_snapshot',
      'shipping_method_snapshot',
      'payment_method_snapshot',
      'totals_snapshot',
      'metadata',
    ]

    const resolveFields = (query: Record<string, unknown>): string[] => {
      const options = buildDocumentCrudOptions(orderBinding)
      const fields = options.list.fields
      expect(typeof fields).toBe('function')
      return (fields as (q: any) => string[])(query)
    }

    it('drops large detail-only JSONB snapshot columns from grid listings', () => {
      const gridFields = resolveFields({})
      for (const column of detailOnlySnapshotColumns) {
        expect(gridFields).not.toContain(column)
      }
    })

    it('keeps customer_snapshot in grid listings (grid renders customer name/email)', () => {
      const gridFields = resolveFields({})
      expect(gridFields).toContain('customer_snapshot')
    })

    it('keeps the scalar columns the grid renders', () => {
      const gridFields = resolveFields({})
      for (const column of [
        'id',
        'order_number',
        'status',
        'channel_id',
        'currency_code',
        'line_item_count',
        'grand_total_net_amount',
        'grand_total_gross_amount',
        'placed_at',
        'created_at',
        'updated_at',
      ]) {
        expect(gridFields).toContain(column)
      }
    })

    it('returns the full projection (including detail-only snapshots) for single-document fetches', () => {
      const detailFields = resolveFields({ id: '11111111-1111-1111-1111-111111111111' })
      for (const column of detailOnlySnapshotColumns) {
        expect(detailFields).toContain(column)
      }
      expect(detailFields).toContain('customer_snapshot')
    })

    it('does not narrow the projection when filtering a grid by customerId (multiple rows)', () => {
      const gridFields = resolveFields({ customerId: '22222222-2222-2222-2222-222222222222' })
      for (const column of detailOnlySnapshotColumns) {
        expect(gridFields).not.toContain(column)
      }
    })
  })
  describe('afterList composition', () => {
    beforeEach(() => {
      mockRecalculateOrderTotalsForDisplay.mockReset()
    })

    const periodQuery = {
      selectFrom: jest.fn().mockReturnThis(),
      select: jest.fn().mockReturnThis(),
      distinct: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      execute: jest.fn(async () => []),
    }

    const orderBinding = {
      kind: 'order' as const,
      entity: SalesOrder,
      entityId: E.sales.sales_order,
      numberField: 'orderNumber' as const,
      createCommandId: 'sales.orders.create',
      updateCommandId: 'sales.orders.update',
      deleteCommandId: 'sales.orders.delete',
      manageFeature: 'sales.orders.manage',
      viewFeature: 'sales.orders.view',
    }

    it('preserves a document custom field flattened by full export while excluding the native address column', async () => {
      const options = buildDocumentCrudOptions(orderBinding)
      const id = '11111111-1111-4111-8111-111111111111'
      const query = options.list.schema.parse({ id, format: 'json', full: 'true' })
      expect(options.list.fields(query)).not.toContain('address_custom_values')
      expect(options.list.fields(options.list.schema.parse({}))).not.toContain('address_custom_values')
      const payload = { items: [{ id, address_custom_values: 'Document custom field' }] }
      const ctx = { query, container: { resolve: () => ({ find: jest.fn().mockResolvedValue([]) }) } }
      await options.hooks.afterList(payload, ctx as never)
      expect(payload.items[0].address_custom_values).toBe('Document custom field')
    })

    it('combines detail address custom values, recurrence, and organization-scoped manage permission', async () => {
      const options = buildDocumentCrudOptions(orderBinding)
      const id = '11111111-1111-4111-8111-111111111111'
      const tenantId = '22222222-2222-4222-8222-222222222222'
      const organizationId = '33333333-3333-4333-8333-333333333333'
      const userHasAllFeatures = jest.fn(async () => true)
      const document = { id, tenantId, organizationId, addressCustomValues: { shipping: { note: 'Loading dock' } } }
      const em = {
        getKysely: () => periodQuery,
        find: jest.fn(async (entity: { name?: string }) => {
          if (entity.name === 'SalesOrder') return [document]
          if (entity.name === 'CustomFieldDef') return [{ key: 'note', kind: 'text', isActive: true, tenantId, organizationId }]
          if (entity.name === 'SalesOrderRecurrence') return [{
            orderId: id, frequency: 'monthly', startsOn: '2027-01-31', anchorDay: null, periodCount: 3,
            endsOn: '2027-04-29', nextInvoiceOn: '2027-01-31', status: 'scheduled', scheduleVersion: 1,
          }]
          return []
        }),
      }
      const ctx = {
        query: options.list.schema.parse({ id }),
        auth: { sub: 'user-1', tenantId, orgId: organizationId },
        selectedOrganizationId: organizationId,
        container: { resolve: (token: string) => token === 'em' ? em : { userHasAllFeatures } },
      }
      const payload = { items: [{ id, tenantId, organizationId }] as Array<Record<string, unknown>> }

      await options.hooks.afterList(payload, ctx as never)

      expect(payload.items[0]).toMatchObject({
        shippingAddressCustomValues: { note: 'Loading dock' },
        recurrence: { frequency: 'monthly', startsOn: '2027-01-31', locked: false },
        canManageRecurrence: true,
      })
      expect(userHasAllFeatures).toHaveBeenCalledWith('user-1', ['sales.orders.manage'], { tenantId, organizationId })
    })

    // The channel-name resolution is appended to an afterList hook that already attaches tags.
    // Assigning the hook instead of extending it would silently drop that work, so this pins
    // that both still run off one list payload.
    it('should still attach tags alongside the channel names', async () => {
      const options = buildDocumentCrudOptions(orderBinding)
      const channelId = '11111111-1111-4111-8111-111111111111'
      const assignments = [
        { documentId: 'doc-1', tag: { id: 'tag-1', label: 'Priority', color: '#fff' } },
      ]
      const channels = [{ id: channelId, name: 'Web shop', code: 'web-shop' }]
      const entitiesSeen: string[] = []
      const em = {
        getKysely: () => periodQuery,
        find: (entity: { name?: string }, where: Record<string, unknown>) => {
          const name = entity?.name ?? ''
          entitiesSeen.push(name)
          if ('documentId' in where) return Promise.resolve(assignments)
          const ids = ((where.id as { $in?: string[] })?.$in ?? []) as string[]
          return Promise.resolve(channels.filter((channel) => ids.includes(channel.id)))
        },
      }
      const ctx = {
        container: { resolve: (token: string) => (token === 'em' ? em : null) },
        auth: { tenantId: 'ten-1', orgId: 'org-1' },
        selectedOrganizationId: 'org-1',
      }
      // Two items keeps the single-order totals branch out of this test; it needs a live container.
      const payload = {
        items: [
          { id: 'doc-1', channelId },
          { id: 'doc-2', channelId: null },
        ] as Array<Record<string, unknown>>,
      }

      await options.hooks.afterList(payload, ctx as never)

      expect(payload.items[0].tags).toEqual([{ id: 'tag-1', label: 'Priority', color: '#fff' }])
      expect(payload.items[0].channelName).toBe('Web shop')
      expect(payload.items[0].recurrence).toBeNull()
      expect(entitiesSeen).toEqual([
        'SalesDocumentTagAssignment',
        'SalesChannel',
        'SalesOrderRecurrence',
        'SalesOrder',
      ])
    })

    it('keeps persisted totals when the response contains exactly one order (#5438)', async () => {
      mockRecalculateOrderTotalsForDisplay.mockResolvedValue({
        subtotalNetAmount: 549.9,
        subtotalGrossAmount: 549.9,
        discountTotalAmount: 45,
        taxTotalAmount: 0,
        shippingNetAmount: 24.9,
        shippingGrossAmount: 24.9,
        surchargeTotalAmount: 0,
        grandTotalNetAmount: 549.9,
        grandTotalGrossAmount: 549.9,
        paidTotalAmount: 0,
        refundedTotalAmount: 0,
        outstandingAmount: 549.9,
      })

      const options = buildDocumentCrudOptions(orderBinding)
      const em = {
        getKysely: () => periodQuery,
        find: jest.fn(async () => []),
        fork: jest.fn(function fork(this: { find: unknown }) {
          return this
        }),
      }
      const ctx = {
        container: { resolve: (token: string) => (token === 'em' ? em : null) },
        auth: { tenantId: 'ten-1', orgId: 'org-1' },
        selectedOrganizationId: 'org-1',
      }
      const payload = {
        items: [
          {
            id: '11111111-1111-4111-8111-111111111111',
            tenantId: 'ten-1',
            organizationId: 'org-1',
            grandTotalGrossAmount: 525,
            outstandingAmount: 525,
            subtotalGrossAmount: 570,
            shippingGrossAmount: 0,
            updatedAt: '2026-08-01T00:00:00.000Z',
          },
        ] as Array<Record<string, unknown>>,
      }

      await options.hooks.afterList(payload, ctx as never)

      expect(mockRecalculateOrderTotalsForDisplay).not.toHaveBeenCalled()
      expect(em.fork).not.toHaveBeenCalled()
      expect(payload.items[0]).toEqual(
        expect.objectContaining({
          grandTotalGrossAmount: 525,
          outstandingAmount: 525,
          subtotalGrossAmount: 570,
          shippingGrossAmount: 0,
          updatedAt: '2026-08-01T00:00:00.000Z',
        }),
      )
    })

    it('attaches exact lineSubtotalNet and lineSubtotalGross on single-document reads and skips external orders (#5494)', async () => {
      const options = buildDocumentCrudOptions(orderBinding)
      const id = '11111111-1111-4111-8111-111111111111'
      const tenantId = '22222222-2222-4222-8222-222222222222'
      const organizationId = '33333333-3333-4333-8333-333333333333'
      const em = {
        getKysely: () => periodQuery,
        find: jest.fn(async (entity: { name?: string }) => {
          if (entity.name === 'SalesOrderLine') {
            return [{ id: 'line-1', totalNetAmount: '100.0000', totalGrossAmount: '123.0000' }]
          }
          return []
        }),
      }
      const currencyPrecisionService = {
        getCurrency: jest.fn(async ({ code }: { code: string }) => ({ code, decimalPlaces: 2, symbol: '$' })),
        getDecimalPlaces: jest.fn(async () => 2),
      }
      const ctx = {
        query: options.list.schema.parse({ id }),
        auth: { sub: 'user-1', tenantId, orgId: organizationId },
        selectedOrganizationId: organizationId,
        container: {
          resolve: (token: string) => {
            if (token === 'em') return em
            if (token === 'currencyPrecisionService') return currencyPrecisionService
            return { userHasAllFeatures: jest.fn(async () => true) }
          },
        },
      }

      const computedPayload = {
        items: [{ id, tenantId, organizationId, currencyCode: 'USD', totalsMode: 'computed' }] as Array<Record<string, unknown>>,
      }
      await options.hooks.afterList(computedPayload, ctx as never)
      expect(computedPayload.items[0].lineSubtotalNet).toEqual({ amount: '100', currencyCode: 'USD' })
      expect(computedPayload.items[0].lineSubtotalGross).toEqual({ amount: '123', currencyCode: 'USD' })

      em.find.mockClear()
      const externalPayload = {
        items: [{ id, tenantId, organizationId, currencyCode: 'USD', totalsMode: 'external' }] as Array<Record<string, unknown>>,
      }
      await options.hooks.afterList(externalPayload, ctx as never)
      expect(externalPayload.items[0].lineSubtotalNet).toBeUndefined()
      expect(externalPayload.items[0].lineSubtotalGross).toBeUndefined()
    })
  })
})
