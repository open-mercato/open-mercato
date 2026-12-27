/**
 * @jest-environment node
 */
import {
  buildAggregateExpression,
  buildDateTruncExpression,
  buildJsonbFieldExpression,
  buildAggregationQuery,
  buildDistinctCurrencyQuery,
  buildGroupSourceRowsQuery,
  resolveGroupExpression,
  isValidGranularity,
  isValidAggregate,
} from '../aggregations'
import { PostgreSqlPlatform } from '@mikro-orm/postgresql'
import { createAnalyticsRegistry } from '../../services/analyticsRegistry'
import { analyticsConfig as salesAnalyticsConfig } from '../../../sales/analytics'
import { analyticsConfig as customersAnalyticsConfig } from '../../../customers/analytics'
import { analyticsConfig as catalogAnalyticsConfig } from '../../../catalog/analytics'

const testRegistry = createAnalyticsRegistry([salesAnalyticsConfig, customersAnalyticsConfig, catalogAnalyticsConfig])

it('keeps the same server scope predicate in aggregate, currency and encrypted-group source reads', () => {
  const options = {
    entityType: 'sales:orders',
    metric: { field: 'grandTotalGrossAmount', aggregate: 'sum' as const },
    scope: { tenantId: 'tenant', organizationIds: ['organization'] },
    registry: testRegistry,
    authorizationPredicate: { sql: 'organization_id = ? AND id <> ?', params: ['organization', 'forbidden-record'] },
  }
  const queries = [
    buildAggregationQuery(options),
    buildDistinctCurrencyQuery(options),
    buildGroupSourceRowsQuery({ ...options, groupColumn: 'status', rowLimit: 100 }),
  ]
  for (const query of queries) {
    expect(query).not.toBeNull()
    expect(query?.sql).toContain('(organization_id = ? AND id <> ?)')
    expect(query?.params).toEqual(expect.arrayContaining(['tenant', 'organization', 'forbidden-record']))
  }
})

describe('aggregations', () => {
  describe('isValidGranularity', () => {
    it('returns true for valid granularities', () => {
      expect(isValidGranularity('day')).toBe(true)
      expect(isValidGranularity('week')).toBe(true)
      expect(isValidGranularity('month')).toBe(true)
      expect(isValidGranularity('quarter')).toBe(true)
      expect(isValidGranularity('year')).toBe(true)
    })

    it('returns false for invalid granularities', () => {
      expect(isValidGranularity('invalid')).toBe(false)
      expect(isValidGranularity('')).toBe(false)
      expect(isValidGranularity(null)).toBe(false)
      expect(isValidGranularity(undefined)).toBe(false)
      expect(isValidGranularity(123)).toBe(false)
    })
  })

  describe('isValidAggregate', () => {
    it('returns true for valid aggregates', () => {
      expect(isValidAggregate('count')).toBe(true)
      expect(isValidAggregate('sum')).toBe(true)
      expect(isValidAggregate('avg')).toBe(true)
      expect(isValidAggregate('min')).toBe(true)
      expect(isValidAggregate('max')).toBe(true)
    })

    it('returns false for invalid aggregates', () => {
      expect(isValidAggregate('invalid')).toBe(false)
      expect(isValidAggregate('COUNT')).toBe(false) // case sensitive
      expect(isValidAggregate('')).toBe(false)
      expect(isValidAggregate(null)).toBe(false)
    })
  })

  describe('isValidEntityType (via registry)', () => {
    it('returns true for valid entity types', () => {
      expect(testRegistry.isValidEntityType('sales:orders')).toBe(true)
      expect(testRegistry.isValidEntityType('sales:order_lines')).toBe(true)
      expect(testRegistry.isValidEntityType('customers:entities')).toBe(true)
      expect(testRegistry.isValidEntityType('customers:deals')).toBe(true)
      expect(testRegistry.isValidEntityType('catalog:products')).toBe(true)
    })

    it('returns false for invalid entity types', () => {
      expect(testRegistry.isValidEntityType('invalid')).toBe(false)
      expect(testRegistry.isValidEntityType('sales:invalid')).toBe(false)
      expect(testRegistry.isValidEntityType('')).toBe(false)
    })
  })

  describe('getEntityTypeConfig (via registry)', () => {
    it('returns config for valid entity types', () => {
      const config = testRegistry.getEntityTypeConfig('sales:orders')
      expect(config).not.toBeNull()
      expect(config?.tableName).toBe('sales_orders')
      expect(config?.dateField).toBe('placed_at')
    })

    it('returns null for invalid entity types', () => {
      expect(testRegistry.getEntityTypeConfig('invalid')).toBeNull()
    })
  })

  describe('getFieldMapping (via registry)', () => {
    it('returns mapping for valid fields', () => {
      const mapping = testRegistry.getFieldMapping('sales:orders', 'grandTotalGrossAmount')
      expect(mapping).not.toBeNull()
      expect(mapping?.dbColumn).toBe('grand_total_gross_amount')
      expect(mapping?.type).toBe('numeric')
    })

    it('returns null for invalid fields', () => {
      expect(testRegistry.getFieldMapping('sales:orders', 'invalidField')).toBeNull()
    })

    it('returns null for invalid entity types', () => {
      expect(testRegistry.getFieldMapping('invalid', 'grandTotalGrossAmount')).toBeNull()
    })
  })

  describe('buildAggregateExpression', () => {
    it('builds COUNT(*) for count with id column', () => {
      expect(buildAggregateExpression('count', 'id')).toBe('COUNT(*)')
    })

    it('builds COUNT(column) for count with other columns', () => {
      expect(buildAggregateExpression('count', 'status')).toBe('COUNT(status)')
    })

    it('builds SUM with COALESCE', () => {
      expect(buildAggregateExpression('sum', 'amount')).toBe('COALESCE(SUM(amount::numeric), 0)')
    })

    it('builds AVG with COALESCE', () => {
      expect(buildAggregateExpression('avg', 'amount')).toBe('COALESCE(AVG(amount::numeric), 0)')
    })

    it('builds MIN', () => {
      expect(buildAggregateExpression('min', 'amount')).toBe('MIN(amount::numeric)')
    })

    it('builds MAX', () => {
      expect(buildAggregateExpression('max', 'amount')).toBe('MAX(amount::numeric)')
    })
  })

  describe('buildDateTruncExpression', () => {
    it('builds DATE_TRUNC for valid granularity', () => {
      expect(buildDateTruncExpression('created_at', 'day')).toBe("DATE_TRUNC('day', created_at)")
      expect(buildDateTruncExpression('created_at', 'month')).toBe("DATE_TRUNC('month', created_at)")
    })

    it('throws for invalid granularity', () => {
      expect(() => buildDateTruncExpression('created_at', 'invalid' as any)).toThrow('Invalid granularity')
    })

    it('keeps the ISO Monday week when no week start or Monday is configured', () => {
      expect(buildDateTruncExpression('created_at', 'week')).toBe("DATE_TRUNC('week', created_at)")
      expect(buildDateTruncExpression('created_at', 'week', 1)).toBe("DATE_TRUNC('week', created_at)")
    })

    it('shifts week buckets to start on the configured day', () => {
      expect(buildDateTruncExpression('created_at', 'week', 0)).toBe(
        "(DATE_TRUNC('week', created_at + INTERVAL '1 days') - INTERVAL '1 days')",
      )
      expect(buildDateTruncExpression('created_at', 'week', 6)).toBe(
        "(DATE_TRUNC('week', created_at + INTERVAL '2 days') - INTERVAL '2 days')",
      )
    })

    it('ignores the week start for other granularities', () => {
      expect(buildDateTruncExpression('created_at', 'month', 0)).toBe("DATE_TRUNC('month', created_at)")
      expect(buildDateTruncExpression('created_at', 'day', 6)).toBe("DATE_TRUNC('day', created_at)")
    })

    it('rejects a week start outside 0–6 instead of interpolating it', () => {
      expect(() => buildDateTruncExpression('created_at', 'week', 7)).toThrow('Invalid weekStartsOn')
      expect(() => buildDateTruncExpression('created_at', 'week', 1.5)).toThrow('Invalid weekStartsOn')
    })

    it('puts every day of the week in the bucket that starts on the configured day', () => {
      // Mirrors the SQL: Postgres DATE_TRUNC('week', x) is the Monday on or before x.
      const isoMondayOnOrBefore = (date: Date) => {
        const result = new Date(date)
        result.setUTCDate(result.getUTCDate() - ((result.getUTCDay() + 6) % 7))
        return result
      }
      const shiftDays = (weekStartsOn: number) => {
        const match = /INTERVAL '(\d+) days'/.exec(buildDateTruncExpression('x', 'week', weekStartsOn))
        return match ? Number(match[1]) : 0
      }
      for (let weekStartsOn = 0; weekStartsOn <= 6; weekStartsOn += 1) {
        const shift = shiftDays(weekStartsOn)
        for (let offset = 0; offset < 14; offset += 1) {
          const day = new Date(Date.UTC(2026, 5, 1 + offset))
          const shifted = new Date(day)
          shifted.setUTCDate(shifted.getUTCDate() + shift)
          const bucket = isoMondayOnOrBefore(shifted)
          bucket.setUTCDate(bucket.getUTCDate() - shift)
          expect(bucket.getUTCDay()).toBe(weekStartsOn)
          expect(bucket.getTime()).toBeLessThanOrEqual(day.getTime())
          expect(day.getTime() - bucket.getTime()).toBeLessThan(7 * 24 * 60 * 60 * 1000)
        }
      }
    })
  })

  describe('buildJsonbFieldExpression', () => {
    it('builds single-level JSONB access', () => {
      expect(buildJsonbFieldExpression('data', 'name')).toBe("data->>'name'")
    })

    it('builds nested JSONB access', () => {
      expect(buildJsonbFieldExpression('data', 'address.city')).toBe("data->'address'->>'city'")
    })

    it('builds deeply nested JSONB access', () => {
      expect(buildJsonbFieldExpression('data', 'a.b.c')).toBe("data->'a'->'b'->>'c'")
    })

    it('throws for invalid path parts', () => {
      expect(() => buildJsonbFieldExpression('data', 'invalid-path')).toThrow('Invalid JSONB path part')
      expect(() => buildJsonbFieldExpression('data', '123invalid')).toThrow('Invalid JSONB path part')
      expect(() => buildJsonbFieldExpression('data', 'valid.123invalid')).toThrow('Invalid JSONB path part')
    })

    it('allows valid identifier characters', () => {
      expect(buildJsonbFieldExpression('data', 'valid_name')).toBe("data->>'valid_name'")
      expect(buildJsonbFieldExpression('data', '_private')).toBe("data->>'_private'")
      expect(buildJsonbFieldExpression('data', 'CamelCase')).toBe("data->>'CamelCase'")
    })
  })

  describe('buildAggregationQuery', () => {
    const baseOptions = {
      entityType: 'sales:orders',
      metric: { field: 'grandTotalGrossAmount', aggregate: 'sum' as const },
      scope: { tenantId: 'tenant-123' },
      registry: testRegistry,
    }

    it('builds basic aggregation query', () => {
      const result = buildAggregationQuery(baseOptions)
      expect(result).not.toBeNull()
      expect(result?.sql).toContain('SELECT')
      expect(result?.sql).toContain('COALESCE(SUM(grand_total_gross_amount::numeric), 0)')
      expect(result?.sql).toContain('FROM "sales_orders"')
      expect(result?.sql).toContain('tenant_id = ?')
      expect(result?.params).toContain('tenant-123')
    })

    it('includes organization filter when provided', () => {
      const result = buildAggregationQuery({
        ...baseOptions,
        scope: { tenantId: 'tenant-123', organizationIds: ['org-1', 'org-2'] },
      })
      expect(result?.sql).toContain('organization_id = ANY(?::uuid[])')
      expect(result?.params).toContain('{org-1,org-2}')
    })

    it('turns an explicit empty organization scope into an always-false predicate', () => {
      const result = buildAggregationQuery({
        ...baseOptions,
        scope: { tenantId: 'tenant-123', organizationIds: [] },
      })
      expect(result?.sql).toContain('organization_id = ANY(?::uuid[])')
      expect(result?.params).toContain('{}')
    })

    it('includes date range filter', () => {
      const start = new Date('2024-01-01')
      const end = new Date('2024-01-31')
      const result = buildAggregationQuery({
        ...baseOptions,
        dateRange: { field: 'placedAt', start, end },
      })
      expect(result?.sql).toContain('placed_at >= ?')
      expect(result?.sql).toContain('placed_at <= ?')
      expect(result?.params).toContain(start)
      expect(result?.params).toContain(end)
    })

    it('bounds groups by default when no limit is supplied', () => {
      const result = buildAggregationQuery({
        ...baseOptions,
        groupBy: { field: 'status' },
      })
      expect(result?.sql).toContain('GROUP BY status')
      expect(result?.sql).toContain('status AS group_key')
      expect(result?.sql).toContain('LIMIT 101')
    })

    it('includes groupBy with granularity for timestamp fields', () => {
      const result = buildAggregationQuery({
        ...baseOptions,
        groupBy: { field: 'placedAt', granularity: 'month' },
      })
      expect(result?.sql).toContain("DATE_TRUNC('month', placed_at)")
      expect(result?.sql).toContain('GROUP BY')
      expect(result?.sql).toContain('ORDER BY group_key ASC')
    })

    it('groups weeks from the configured first day of the week', () => {
      const result = buildAggregationQuery({
        ...baseOptions,
        groupBy: { field: 'placedAt', granularity: 'week' },
        weekStartsOn: 0,
      })
      const bucket =
        "(((DATE_TRUNC('week', placed_at + INTERVAL '1 days') - INTERVAL '1 days'))::timestamp AT TIME ZONE 'UTC')"
      expect(result?.sql).toContain(`SELECT ${bucket} AS group_key`)
      expect(result?.sql).toContain(`GROUP BY ${bucket}`)
    })

    it('probes for a hidden group after the requested limit', () => {
      const result = buildAggregationQuery({
        ...baseOptions,
        groupBy: { field: 'status', limit: 10 },
      })
      expect(result?.sql).toContain('LIMIT 11')
    })

    it('caps the visible groups at 100 plus one overflow probe', () => {
      const result = buildAggregationQuery({
        ...baseOptions,
        groupBy: { field: 'status', limit: 200 },
      })
      expect(result?.sql).toContain('LIMIT 101')
    })

    it('includes deleted_at IS NULL filter', () => {
      const result = buildAggregationQuery(baseOptions)
      expect(result?.sql).toContain('deleted_at IS NULL')
    })

    it('handles various filter operators', () => {
      const result = buildAggregationQuery({
        ...baseOptions,
        filters: [
          { field: 'status', operator: 'eq', value: 'completed' },
          { field: 'grandTotalGrossAmount', operator: 'gte', value: 100 },
        ],
      })
      expect(result?.sql).toContain('status = ?')
      expect(result?.sql).toContain('grand_total_gross_amount >= ?')
    })

    it('expands an in filter into one placeholder and one parameter per member', () => {
      const result = buildAggregationQuery({
        ...baseOptions,
        filters: [{ field: 'status', operator: 'in', value: ['completed', 'shipped'] }],
      })
      expect(result?.sql).toContain('status IN (?, ?)')
      expect(result?.params).toEqual(['tenant-123', 'completed', 'shipped'])
    })

    it('expands a not_in filter into one placeholder and one parameter per member', () => {
      const result = buildAggregationQuery({
        ...baseOptions,
        filters: [{ field: 'status', operator: 'not_in', value: ['cancelled', 'refunded'] }],
      })
      expect(result?.sql).toContain('status NOT IN (?, ?)')
      expect(result?.params).toEqual(['tenant-123', 'cancelled', 'refunded'])
    })

    it('treats a single-member set filter like any other set filter', () => {
      const result = buildAggregationQuery({
        ...baseOptions,
        filters: [{ field: 'status', operator: 'in', value: ['completed'] }],
      })
      expect(result?.sql).toContain('status IN (?)')
      expect(result?.params).toEqual(['tenant-123', 'completed'])
    })

    it('accepts a scalar value for a set filter', () => {
      const result = buildAggregationQuery({
        ...baseOptions,
        filters: [{ field: 'status', operator: 'not_in', value: 'cancelled' }],
      })
      expect(result?.sql).toContain('status NOT IN (?)')
      expect(result?.params).toEqual(['tenant-123', 'cancelled'])
    })

    it('renders an empty set filter as a constant instead of empty parentheses', () => {
      const emptyIn = buildAggregationQuery({
        ...baseOptions,
        filters: [{ field: 'status', operator: 'in', value: [] }],
      })
      expect(emptyIn?.sql).toContain('AND FALSE')
      expect(emptyIn?.sql).not.toContain('IN ()')
      expect(emptyIn?.params).toEqual(['tenant-123'])

      const emptyNotIn = buildAggregationQuery({
        ...baseOptions,
        filters: [{ field: 'status', operator: 'not_in', value: undefined }],
      })
      expect(emptyNotIn?.sql).toContain('AND TRUE')
      expect(emptyNotIn?.params).toEqual(['tenant-123'])
    })

    /**
     * The request schema refuses these shapes at the API boundary; these cases pin the builder's
     * own behaviour for in-process callers, whose filter values are typed as `unknown`. Rendering
     * them would produce `IN (NULL)` — no rows, no error — which on a dashboard is a silent zero.
     */
    it('refuses a null set filter value instead of rendering IN (NULL)', () => {
      expect(() =>
        buildAggregationQuery({
          ...baseOptions,
          filters: [{ field: 'status', operator: 'in', value: null }],
        }),
      ).toThrow(/must not be null or undefined/)
    })

    it('refuses a null member inside a set filter, the classic NOT IN trap', () => {
      expect(() =>
        buildAggregationQuery({
          ...baseOptions,
          filters: [{ field: 'status', operator: 'in', value: [null] }],
        }),
      ).toThrow(/must not be null or undefined/)

      expect(() =>
        buildAggregationQuery({
          ...baseOptions,
          filters: [{ field: 'status', operator: 'not_in', value: ['cancelled', null, 'refunded'] }],
        }),
      ).toThrow(/must not be null or undefined/)
    })

    it('keeps falsy members that are not null', () => {
      const result = buildAggregationQuery({
        ...baseOptions,
        filters: [{ field: 'status', operator: 'in', value: ['', 0, false] }],
      })
      expect(result?.sql).toContain('status IN (?, ?, ?)')
      expect(result?.params).toEqual(['tenant-123', '', 0, false])
    })

    /**
     * `col = NULL` and `col != NULL` are never TRUE under SQL three-valued logic, so binding a raw
     * null for the equality operators returned an empty aggregation that is indistinguishable from
     * a genuinely empty result — a silent zero on a reporting surface (#5016). The scalar branch of
     * `widgetDataFilterSchema` types `value` as `z.unknown().optional()`, so the shape reaches the
     * builder straight from the HTTP boundary and not only from in-process callers.
     */
    it('compares an eq filter to null with IS NULL and binds no parameter', () => {
      const result = buildAggregationQuery({
        ...baseOptions,
        filters: [{ field: 'customerEntityId', operator: 'eq', value: null }],
      })
      expect(result?.sql).toContain('customer_entity_id IS NULL')
      expect(result?.sql).not.toContain('customer_entity_id = ?')
      expect(result?.params).toEqual(['tenant-123'])
    })

    it('compares a neq filter to null with IS NOT NULL and binds no parameter', () => {
      const result = buildAggregationQuery({
        ...baseOptions,
        filters: [{ field: 'customerEntityId', operator: 'neq', value: null }],
      })
      expect(result?.sql).toContain('customer_entity_id IS NOT NULL')
      expect(result?.sql).not.toContain('customer_entity_id != ?')
      expect(result?.params).toEqual(['tenant-123'])
    })

    it('keeps binding non-null equality comparisons as parameters', () => {
      // Over-correction guard: only a null value may take the keyword form.
      const result = buildAggregationQuery({
        ...baseOptions,
        filters: [
          { field: 'status', operator: 'eq', value: 'completed' },
          { field: 'paymentStatus', operator: 'neq', value: 'refunded' },
        ],
      })
      expect(result?.sql).toContain('status = ?')
      expect(result?.sql).toContain('payment_status != ?')
      expect(result?.sql).not.toContain('status IS NULL')
      expect(result?.sql).not.toContain('payment_status IS NOT NULL')
      expect(result?.params).toEqual(['tenant-123', 'completed', 'refunded'])
    })

    it('keeps binding falsy non-null equality comparisons as parameters', () => {
      const result = buildAggregationQuery({
        ...baseOptions,
        filters: [{ field: 'status', operator: 'eq', value: '' }],
      })
      expect(result?.sql).toContain('status = ?')
      expect(result?.params).toEqual(['tenant-123', ''])
    })

    it('applies null equality filters to the encrypted group-source row query as well', () => {
      const result = buildGroupSourceRowsQuery({
        ...baseOptions,
        groupColumn: 'shipping_address_snapshot',
        rowLimit: 10,
        filters: [{ field: 'customerEntityId', operator: 'eq', value: null }],
      })
      expect(result?.sql).toContain('customer_entity_id IS NULL')
      expect(result?.params).toEqual(['tenant-123'])
    })

    it('applies set filters to the encrypted group-source row query as well', () => {
      const result = buildGroupSourceRowsQuery({
        ...baseOptions,
        groupColumn: 'shipping_address_snapshot',
        rowLimit: 10,
        filters: [{ field: 'status', operator: 'in', value: ['completed', 'shipped'] }],
      })
      expect(result?.sql).toContain('status IN (?, ?)')
      expect(result?.params).toEqual(['tenant-123', 'completed', 'shipped'])
    })

    /**
     * `WidgetDataService` runs these queries through `em.getConnection().execute(sql, params)`.
     * MikroORM does not hand the parameters to the driver: `AbstractSqlConnection.execute` calls
     * `platform.formatQuery`, which interpolates every value into the SQL string. This suite
     * cannot open a PostgreSQL connection, so it asserts on the output of that same interpolation
     * — the exact text the server receives. End-to-end execution against a live PostgreSQL is
     * covered by `__integration__/TC-DASH-010-set-filter-operators.spec.ts`.
     */
    describe('rendered SQL (PostgreSqlPlatform.formatQuery)', () => {
      const platform = new PostgreSqlPlatform()

      it('renders set filters as a valid PostgreSQL IN list', () => {
        const result = buildAggregationQuery({
          ...baseOptions,
          filters: [
            { field: 'status', operator: 'in', value: ['completed', "o'brien"] },
            { field: 'paymentStatus', operator: 'not_in', value: ['refunded'] },
          ],
        })
        const rendered = platform.formatQuery(result!.sql, result!.params)
        expect(rendered).toContain("status IN ('completed', 'o''brien')")
        expect(rendered).toContain("payment_status NOT IN ('refunded')")
      })

      it('renders null equality filters as SQL null predicates', () => {
        const result = buildAggregationQuery({
          ...baseOptions,
          filters: [
            { field: 'customerEntityId', operator: 'eq', value: null },
            { field: 'channelId', operator: 'neq', value: null },
          ],
        })
        const rendered = platform.formatQuery(result!.sql, result!.params)
        expect(rendered).toContain('customer_entity_id IS NULL')
        expect(rendered).toContain('channel_id IS NOT NULL')
        expect(rendered).not.toContain('= null')
        expect(rendered).not.toContain('!= null')
      })

      it('pins the never-TRUE rendering this fix replaced', () => {
        // Kept as an executable record of the defect in #5016: MikroORM interpolates the parameter
        // rather than binding it, so a raw null reached PostgreSQL as the NULL literal and made the
        // predicate unsatisfiable for every row.
        expect(platform.formatQuery('customer_entity_id = ?', [null])).toBe('customer_entity_id = null')
        expect(platform.formatQuery('customer_entity_id != ?', [null])).toBe('customer_entity_id != null')
      })

      it('pins the array-as-single-parameter rendering this fix replaced', () => {
        // Kept as an executable record of the defect in #4669, and as a canary: the fix assumes
        // MikroORM flattens an array parameter, so this fails loudly if that ever changes.
        // PostgreSQL answers
        // `syntax error at or near ","` for a multi-member list and `malformed array literal`
        // for a single-member one, so `in`/`not_in` failed for every possible value.
        expect(platform.formatQuery('status = ANY(?)', [['completed', 'shipped']])).toBe(
          "status = ANY('completed', 'shipped')",
        )
        expect(platform.formatQuery('status != ALL(?)', [['cancelled']])).toBe("status != ALL('cancelled')")
      })
    })

    it('handles is_null and is_not_null operators without value', () => {
      const result = buildAggregationQuery({
        ...baseOptions,
        filters: [
          { field: 'customerEntityId', operator: 'is_null' },
          { field: 'channelId', operator: 'is_not_null' },
        ],
      })
      expect(result?.sql).toContain('customer_entity_id IS NULL')
      expect(result?.sql).toContain('channel_id IS NOT NULL')
    })

    it('returns null for invalid entity type', () => {
      const result = buildAggregationQuery({
        ...baseOptions,
        entityType: 'invalid',
      })
      expect(result).toBeNull()
    })

    it('returns null for invalid metric field', () => {
      const result = buildAggregationQuery({
        ...baseOptions,
        metric: { field: 'invalidField', aggregate: 'sum' },
      })
      expect(result).toBeNull()
    })
  })

  describe('resolveGroupExpression', () => {
    it('resolves a plain column', () => {
      const resolved = resolveGroupExpression(testRegistry, 'sales:orders', { field: 'status' })
      expect(resolved).toEqual({ expression: 'status', dbColumn: 'status', jsonPath: null })
    })

    it('resolves a timestamp column with granularity', () => {
      const resolved = resolveGroupExpression(testRegistry, 'sales:orders', {
        field: 'placedAt',
        granularity: 'month',
      })
      expect(resolved).toEqual({
        expression: "((DATE_TRUNC('month', placed_at))::timestamp AT TIME ZONE 'UTC')",
        dbColumn: 'placed_at',
        jsonPath: null,
      })
    })

    it('exposes the underlying column and path for JSONB notation', () => {
      const resolved = resolveGroupExpression(testRegistry, 'sales:orders', {
        field: 'shippingAddressSnapshot.region',
      })
      expect(resolved).toEqual({
        expression: "shipping_address_snapshot->>'region'",
        dbColumn: 'shipping_address_snapshot',
        jsonPath: 'region',
      })
    })

    it('returns null for unknown fields', () => {
      expect(resolveGroupExpression(testRegistry, 'sales:orders', { field: 'nope' })).toBeNull()
      expect(resolveGroupExpression(testRegistry, 'sales:orders', { field: 'status.nested' })).toBeNull()
    })
  })

  describe('buildGroupSourceRowsQuery', () => {
    const baseOptions = {
      entityType: 'sales:orders',
      metric: { field: 'grandTotalGrossAmount', aggregate: 'sum' as const },
      scope: { tenantId: 'tenant-123' },
      registry: testRegistry,
      groupColumn: 'shipping_address_snapshot',
      rowLimit: 100,
    }

    it('selects the raw group source next to the metric column', () => {
      const result = buildGroupSourceRowsQuery(baseOptions)
      expect(result?.sql).toContain('SELECT shipping_address_snapshot AS group_source, grand_total_gross_amount AS metric_value')
      expect(result?.sql).toContain('FROM "sales_orders"')
      expect(result?.sql).not.toContain('GROUP BY')
    })

    it('keeps tenant, organization, soft-delete and date scoping', () => {
      const start = new Date('2024-01-01')
      const end = new Date('2024-01-31')
      const result = buildGroupSourceRowsQuery({
        ...baseOptions,
        scope: { tenantId: 'tenant-123', organizationIds: ['org-1'] },
        dateRange: { field: 'placedAt', start, end },
      })
      expect(result?.sql).toContain('tenant_id = ?')
      expect(result?.sql).toContain('organization_id = ANY(?::uuid[])')
      expect(result?.sql).toContain('deleted_at IS NULL')
      expect(result?.sql).toContain('placed_at >= ?')
      expect(result?.params).toEqual(['tenant-123', '{org-1}', start, end])
    })

    it('fetches one row beyond the cap so overflow is detectable', () => {
      expect(buildGroupSourceRowsQuery({ ...baseOptions, rowLimit: 10 })?.sql).toContain('LIMIT 11')
    })

    it('rejects an unsafe group column', () => {
      expect(() => buildGroupSourceRowsQuery({ ...baseOptions, groupColumn: 'a"; drop table x --' })).toThrow(
        'Invalid group column',
      )
    })

    it('returns null for an invalid entity type or metric field', () => {
      expect(buildGroupSourceRowsQuery({ ...baseOptions, entityType: 'invalid' })).toBeNull()
      expect(
        buildGroupSourceRowsQuery({ ...baseOptions, metric: { field: 'nope', aggregate: 'sum' } }),
      ).toBeNull()
    })
  })

  describe('entity type configs (via registry)', () => {
    it('has all expected entity types', () => {
      const entityIds = testRegistry.getAllEntityConfigs().map((c) => c.entityId)
      expect(entityIds).toEqual(
        expect.arrayContaining([
          'sales:orders',
          'sales:order_lines',
          'sales:quotes',
          'customers:entities',
          'customers:deals',
          'catalog:products',
        ]),
      )
      expect(entityIds).toHaveLength(6)
    })

    it('each config has required fields', () => {
      testRegistry.getAllEntityConfigs().forEach((entityConfig) => {
        expect(entityConfig.entityConfig.tableName).toBeDefined()
        expect(entityConfig.entityConfig.dateField).toBeDefined()
        expect(entityConfig.entityConfig.defaultScopeFields).toBeDefined()
        expect(Array.isArray(entityConfig.entityConfig.defaultScopeFields)).toBe(true)
      })
    })
  })

  describe('field mappings (via registry)', () => {
    it('has mappings for all entity types', () => {
      testRegistry.getAllEntityConfigs().forEach((entityConfig) => {
        const mappings = testRegistry.getAllFieldMappings(entityConfig.entityId)
        expect(mappings).toBeDefined()
      })
    })

    it('sales:orders has expected fields', () => {
      const mappings = testRegistry.getAllFieldMappings('sales:orders')
      expect(mappings).not.toBeNull()
      const fields = Object.keys(mappings!)
      expect(fields).toContain('id')
      expect(fields).toContain('grandTotalGrossAmount')
      expect(fields).toContain('status')
      expect(fields).toContain('placedAt')
    })
  })

  describe('buildDistinctCurrencyQuery (#4676)', () => {
    it('reads the distinct per-row currencies over the aggregation scope', () => {
      const query = buildDistinctCurrencyQuery({
        entityType: 'sales:orders',
        dateRange: { field: 'placedAt', start: new Date('2026-01-01'), end: new Date('2026-01-31') },
        scope: { tenantId: 'tenant-1', organizationIds: ['org-1', 'org-2'] },
        registry: testRegistry,
      })

      expect(query).not.toBeNull()
      expect(query!.sql).toContain("SELECT DISTINCT UPPER(NULLIF(BTRIM(currency_code), '')) AS code")
      expect(query!.sql).toContain('FROM "sales_orders"')
      expect(query!.sql).toContain('tenant_id = ?')
      expect(query!.sql).toContain('organization_id = ANY(?::uuid[])')
      expect(query!.sql).toContain('deleted_at IS NULL')
      expect(query!.sql).toContain('placed_at >= ?')
      expect(query!.sql).toContain('placed_at <= ?')
      expect(query!.sql).toContain('LIMIT 2')
      expect(query!.params[0]).toBe('tenant-1')
      expect(query!.params[1]).toBe('{org-1,org-2}')
    })

    it('applies the same filters the aggregation applies', () => {
      const query = buildDistinctCurrencyQuery({
        entityType: 'sales:orders',
        filters: [{ field: 'status', operator: 'eq', value: 'completed' }],
        scope: { tenantId: 'tenant-1' },
        registry: testRegistry,
      })

      expect(query!.sql).toContain('status = ?')
      expect(query!.params).toContain('completed')
    })

    it('covers every entity the money widgets aggregate', () => {
      for (const entityType of ['sales:orders', 'sales:order_lines', 'customers:deals']) {
        const query = buildDistinctCurrencyQuery({
          entityType,
          scope: { tenantId: 'tenant-1' },
          registry: testRegistry,
        })

        expect(query).not.toBeNull()
      }
    })

    it('returns null for an entity that declares no per-row currency column', () => {
      const query = buildDistinctCurrencyQuery({
        entityType: 'catalog:products',
        scope: { tenantId: 'tenant-1' },
        registry: testRegistry,
      })

      expect(query).toBeNull()
    })

    it('normalizes codes before limiting the distinct result', () => {
      const query = buildDistinctCurrencyQuery({
        entityType: 'sales:orders',
        scope: { tenantId: 'tenant-1' },
        registry: testRegistry,
      })

      expect(query!.sql).toContain("UPPER(NULLIF(BTRIM(currency_code), ''))")
      expect(query!.sql).toContain('LIMIT 2')
    })
  })

  describe('identifier validation & own-property safety (#10332)', () => {
    it('supports valid schema-qualified table names and optional absent schema', () => {
      const schemaRegistry = createAnalyticsRegistry([
        {
          entities: [
            {
              entityId: 'analytics:orders',
              requiredFeatures: ['sales.orders.view'],
              entityConfig: {
                tableName: 'sales_orders',
                schema: 'reporting_v2',
                dateField: 'placed_at',
                defaultScopeFields: ['tenant_id', 'organization_id'],
                currencyField: 'currencyCode',
              },
              fieldMappings: {
                id: { dbColumn: 'id', type: 'uuid' },
                amount: { dbColumn: 'grand_total_gross_amount', type: 'numeric' },
                currencyCode: { dbColumn: 'currency_code', type: 'text' },
              },
            },
          ],
        },
      ])

      const agg = buildAggregationQuery({
        entityType: 'analytics:orders',
        metric: { field: 'amount', aggregate: 'sum' },
        scope: { tenantId: 'tenant-1' },
        registry: schemaRegistry,
      })
      expect(agg?.sql).toContain('FROM "reporting_v2"."sales_orders"')

      const distinct = buildDistinctCurrencyQuery({
        entityType: 'analytics:orders',
        scope: { tenantId: 'tenant-1' },
        registry: schemaRegistry,
      })
      expect(distinct?.sql).toContain('FROM "reporting_v2"."sales_orders"')

      const rows = buildGroupSourceRowsQuery({
        entityType: 'analytics:orders',
        metric: { field: 'amount', aggregate: 'sum' },
        scope: { tenantId: 'tenant-1' },
        registry: schemaRegistry,
        groupColumn: 'currency_code',
        rowLimit: 50,
      })
      expect(rows?.sql).toContain('FROM "reporting_v2"."sales_orders"')
    })

    it('rejects unsafe columns directly in expression builders', () => {
      expect(() => buildAggregateExpression('sum', 'amount::numeric) FROM users--')).toThrow(/Invalid column name/)
      expect(() => buildAggregateExpression('count', 'id; DROP TABLE sales_orders')).toThrow(/Invalid column name/)
      expect(() => buildAggregateExpression('invalid' as any, 'amount')).toThrow(/Invalid aggregate/)
      expect(() => buildDateTruncExpression('placed_at); DROP TABLE x--', 'day')).toThrow(/Invalid column name/)
      expect(() => buildJsonbFieldExpression('data; DROP TABLE x--', 'region')).toThrow(/Invalid column name/)
    })

    it('rejects unsafe tableName, schema, and column identifiers even from a custom registry stub', () => {
      const makeStub = (overrides: {
        tableName?: string
        schema?: string
        dbColumn?: string
        currencyField?: string
        currencyColumn?: string
      }) => ({
        getAllEntityConfigs: () => [],
        getEntityConfig: () => null,
        isValidEntityType: () => true,
        getEntityTypeConfig: () => ({
          tableName: overrides.tableName ?? 'sales_orders',
          ...(overrides.schema !== undefined ? { schema: overrides.schema } : {}),
          dateField: 'placed_at',
          defaultScopeFields: ['tenant_id', 'organization_id'],
          ...(overrides.currencyField !== undefined ? { currencyField: overrides.currencyField } : {}),
        }),
        getFieldMapping: (_entityId: string, field: string) => {
          if (field === 'currencyCode') {
            return { dbColumn: overrides.currencyColumn ?? 'currency_code', type: 'text' as const }
          }
          return { dbColumn: overrides.dbColumn ?? 'amount', type: 'numeric' as const }
        },
        getRequiredFeatures: () => null,
        getLabelResolverConfig: () => null,
        getAllFieldMappings: () => null,
      })

      expect(() =>
        buildAggregationQuery({
          entityType: 'sales:orders',
          metric: { field: 'amount', aggregate: 'sum' },
          scope: { tenantId: 't1' },
          registry: makeStub({ tableName: 'sales_orders" ; DROP TABLE x--' }),
        }),
      ).toThrow(/Invalid table name/)

      expect(() =>
        buildAggregationQuery({
          entityType: 'sales:orders',
          metric: { field: 'amount', aggregate: 'sum' },
          scope: { tenantId: 't1' },
          registry: makeStub({ schema: 'bad schema' }),
        }),
      ).toThrow(/Invalid schema name/)

      expect(() =>
        buildAggregationQuery({
          entityType: 'sales:orders',
          metric: { field: 'amount', aggregate: 'sum' },
          scope: { tenantId: 't1' },
          registry: makeStub({ schema: '' }),
        }),
      ).toThrow(/Invalid schema name/)

      expect(() =>
        buildAggregationQuery({
          entityType: 'sales:orders',
          metric: { field: 'amount', aggregate: 'sum' },
          scope: { tenantId: 't1' },
          registry: makeStub({ dbColumn: 'amount + 1' }),
        }),
      ).toThrow(/Invalid column name/)

      expect(() =>
        buildDistinctCurrencyQuery({
          entityType: 'sales:orders',
          scope: { tenantId: 't1' },
          registry: makeStub({ currencyField: 'currencyCode', currencyColumn: 'currency_code; --' }),
        }),
      ).toThrow(/Invalid currency column/)

      expect(() =>
        buildGroupSourceRowsQuery({
          entityType: 'sales:orders',
          metric: { field: 'amount', aggregate: 'sum' },
          scope: { tenantId: 't1' },
          registry: makeStub({ dbColumn: 'amount; --' }),
          groupColumn: 'status',
          rowLimit: 10,
        }),
      ).toThrow(/Invalid column name/)
    })

    it('ignores inherited schema, currencyField, and fieldMappings on prototype-backed objects', () => {
      const entityConfig = Object.create({
        schema: 'injected schema',
        currencyField: 'inheritedCurrency',
      })
      entityConfig.tableName = 'sales_orders'
      entityConfig.dateField = 'placed_at'
      entityConfig.defaultScopeFields = ['tenant_id', 'organization_id']

      const stubRegistry = {
        getAllEntityConfigs: () => [],
        getEntityConfig: () => null,
        isValidEntityType: () => true,
        getEntityTypeConfig: () => entityConfig,
        getFieldMapping: (_entityId: string, field: string) =>
          field === 'amount' ? { dbColumn: 'grand_total_gross_amount', type: 'numeric' as const } : null,
        getRequiredFeatures: () => null,
        getLabelResolverConfig: () => null,
        getAllFieldMappings: () => null,
      }

      const agg = buildAggregationQuery({
        entityType: 'sales:orders',
        metric: { field: 'amount', aggregate: 'sum' },
        scope: { tenantId: 't1' },
        registry: stubRegistry,
      })
      expect(agg?.sql).toContain('FROM "sales_orders"')
      expect(agg?.sql).not.toContain('injected schema')

      const distinct = buildDistinctCurrencyQuery({
        entityType: 'sales:orders',
        scope: { tenantId: 't1' },
        registry: stubRegistry,
      })
      expect(distinct).toBeNull()
    })
  })

})

describe('declared conditions and group sort', () => {
  const scope = { tenantId: 'tenant-1', organizationIds: ['org-1'] }

  it('appends declared conditions after the raw filters and keeps the parameter order', () => {
    const query = buildAggregationQuery({
      entityType: 'customers:deals',
      metric: { field: 'valueAmount', aggregate: 'sum' },
      filters: [{ field: 'status', operator: 'eq', value: 'open' }],
      declaredConditions: [
        { dbColumn: 'owner_user_id', operator: 'in', values: ['owner-1', 'owner-2'], includeEmpty: true },
        { dbColumn: 'pipeline_stage', operator: 'not_in', values: ['lost'], includeEmpty: false },
      ],
      scope,
      registry: testRegistry,
    })

    expect(query?.sql).toContain(
      'status = ? AND (owner_user_id IN (?, ?) OR owner_user_id IS NULL) AND (pipeline_stage NOT IN (?) OR pipeline_stage IS NULL)',
    )
    expect(query?.params).toEqual(['tenant-1', '{org-1}', 'open', 'owner-1', 'owner-2', 'lost'])
  })

  it('applies declared conditions to the currency check and the encrypted group scan', () => {
    const declaredConditions = [{ dbColumn: 'channel_id', operator: 'in' as const, values: ['channel-1'], includeEmpty: false }]
    const currency = buildDistinctCurrencyQuery({ entityType: 'sales:orders', declaredConditions, scope, registry: testRegistry })
    const rows = buildGroupSourceRowsQuery({
      entityType: 'sales:orders',
      metric: { field: 'grandTotalGrossAmount', aggregate: 'sum' },
      declaredConditions,
      scope,
      registry: testRegistry,
      groupColumn: 'customer_snapshot',
      rowLimit: 10,
    })

    expect(currency?.sql).toContain('channel_id IN (?)')
    expect(rows?.sql).toContain('channel_id IN (?)')
    expect(rows?.params).toEqual(['tenant-1', '{org-1}', 'channel-1'])
  })

  it('orders groups from the smallest value when asked, so a limit keeps the smallest groups', () => {
    const query = buildAggregationQuery({
      entityType: 'sales:orders',
      metric: { field: 'grandTotalGrossAmount', aggregate: 'sum' },
      groupBy: { field: 'status', limit: 5, sort: { by: 'value', direction: 'asc' } },
      scope,
      registry: testRegistry,
    })

    expect(query?.sql).toContain('ORDER BY value ASC NULLS LAST LIMIT 6')
  })

  it('keeps value descending in SQL for label sort and never reorders a time series', () => {
    const byLabel = buildAggregationQuery({
      entityType: 'sales:orders',
      metric: { field: 'id', aggregate: 'count' },
      groupBy: { field: 'status', sort: { by: 'label', direction: 'asc' } },
      scope,
      registry: testRegistry,
    })
    const series = buildAggregationQuery({
      entityType: 'sales:orders',
      metric: { field: 'id', aggregate: 'count' },
      groupBy: { field: 'placedAt', granularity: 'day', sort: { by: 'value', direction: 'asc' } },
      scope,
      registry: testRegistry,
    })

    expect(byLabel?.sql).toContain('ORDER BY value DESC NULLS LAST')
    expect(series?.sql).toContain('ORDER BY group_key ASC')
  })
})
