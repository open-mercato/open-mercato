import type { Dataset } from '@open-mercato/shared/modules/reports/dsl'
import {
  checkMaterializationSize,
  computeNextRefreshAt,
  computeRetryAt,
  isMaterializationDue,
  isMaterializationStale,
  MATERIALIZE_MAX_GROUPS,
  onChangeDueAt,
  parseMaterializationPolicy,
  policyParameterSets,
  readMaterializeMaxPerTenant,
} from '../lib/materialize'
import { createDebouncer, datasetsAffectedByEvent, parseDataChangeEvent } from '../lib/data-invalidation'

const t0 = new Date('2026-12-03T10:00:00.000Z')
const minutes = (n: number) => n * 60_000

describe('materialisation policy', () => {
  it('accepts interval (15 min – 24 h) and on_change policies', () => {
    expect(parseMaterializationPolicy({ refreshPolicy: 'interval', intervalMinutes: 15 })).toEqual({ refreshPolicy: 'interval', intervalMinutes: 15 })
    expect(parseMaterializationPolicy({ refreshPolicy: 'on_change' })).toEqual({ refreshPolicy: 'on_change' })
  })

  it('rejects out-of-range intervals, a missing interval and more than 20 parameter sets', () => {
    expect(parseMaterializationPolicy({ refreshPolicy: 'interval', intervalMinutes: 5 })).toBeNull()
    expect(parseMaterializationPolicy({ refreshPolicy: 'interval', intervalMinutes: 2000 })).toBeNull()
    expect(parseMaterializationPolicy({ refreshPolicy: 'interval' })).toBeNull()
    expect(parseMaterializationPolicy({ refreshPolicy: 'on_change', parameterSets: Array.from({ length: 21 }, () => ({})) })).toBeNull()
    expect(parseMaterializationPolicy(null)).toBeNull()
  })

  it('precomputes default parameters when no sets are listed', () => {
    expect(policyParameterSets({ refreshPolicy: 'on_change' })).toEqual([{}])
    expect(policyParameterSets({ refreshPolicy: 'on_change', parameterSets: [{ region: 'eu' }, { region: 'us' }] })).toHaveLength(2)
  })

  it('reads the per-tenant limit (default 100)', () => {
    expect(readMaterializeMaxPerTenant({})).toBe(100)
    expect(readMaterializeMaxPerTenant({ OM_REPORTS_MATERIALIZE_MAX_PER_TENANT: '7' })).toBe(7)
  })
})

describe('materialisation due-time maths', () => {
  it('interval: next refresh one interval after the refresh', () => {
    expect(computeNextRefreshAt({ refreshPolicy: 'interval', intervalMinutes: 30 }, t0).getTime()).toBe(t0.getTime() + minutes(30))
  })

  it('interval: clamps to the 15 min – 24 h range', () => {
    expect(computeNextRefreshAt({ refreshPolicy: 'interval', intervalMinutes: 1 }, t0).getTime()).toBe(t0.getTime() + minutes(15))
    expect(computeNextRefreshAt({ refreshPolicy: 'interval', intervalMinutes: 99999 }, t0).getTime()).toBe(t0.getTime() + minutes(1440))
  })

  it('on_change: daily safety refresh when no change arrives', () => {
    expect(computeNextRefreshAt({ refreshPolicy: 'on_change' }, t0).getTime()).toBe(t0.getTime() + minutes(1440))
  })

  it('on_change: a data change is due at least 5 min after the last refresh', () => {
    expect(onChangeDueAt(t0, new Date(t0.getTime() + minutes(1))).getTime()).toBe(t0.getTime() + minutes(5))
    const later = new Date(t0.getTime() + minutes(20))
    expect(onChangeDueAt(t0, later)).toEqual(later)
    expect(onChangeDueAt(null, later)).toEqual(later)
  })

  it('retries a failed refresh after one interval (15 min for on_change)', () => {
    expect(computeRetryAt({ refreshPolicy: 'interval', intervalMinutes: 60 }, t0).getTime()).toBe(t0.getTime() + minutes(60))
    expect(computeRetryAt({ refreshPolicy: 'on_change' }, t0).getTime()).toBe(t0.getTime() + minutes(15))
  })

  it('stale = older than 2x interval, a pending change, or never computed', () => {
    const row = { refreshPolicy: 'interval' as const, intervalMinutes: 30, asOf: t0, status: 'fresh' as const }
    expect(isMaterializationStale(row, new Date(t0.getTime() + minutes(60)))).toBe(false)
    expect(isMaterializationStale(row, new Date(t0.getTime() + minutes(61)))).toBe(true)
    expect(isMaterializationStale({ ...row, refreshPolicy: 'on_change', status: 'stale' }, t0)).toBe(true)
    expect(isMaterializationStale({ ...row, refreshPolicy: 'on_change' }, new Date(t0.getTime() + minutes(5000)))).toBe(false)
    expect(isMaterializationStale({ ...row, asOf: null }, t0)).toBe(true)
  })

  it('due = next refresh reached; an abandoned refreshing row becomes due after 15 min', () => {
    expect(isMaterializationDue({ nextRefreshAt: t0, status: 'fresh', updatedAt: t0 }, t0)).toBe(true)
    expect(isMaterializationDue({ nextRefreshAt: new Date(t0.getTime() + 1), status: 'fresh', updatedAt: t0 }, t0)).toBe(false)
    expect(isMaterializationDue({ nextRefreshAt: t0, status: 'refreshing', updatedAt: t0 }, new Date(t0.getTime() + minutes(10)))).toBe(false)
    expect(isMaterializationDue({ nextRefreshAt: t0, status: 'refreshing', updatedAt: t0 }, new Date(t0.getTime() + minutes(16)))).toBe(true)
  })

  it('enforces the 10 000 groups / 5 MB size limits', () => {
    expect(checkMaterializationSize({ rows: [{ a: 1 }] }).ok).toBe(true)
    expect(checkMaterializationSize({ rows: Array.from({ length: MATERIALIZE_MAX_GROUPS + 1 }, () => ({})) })).toMatchObject({ ok: false, reason: 'too_many_groups' })
    expect(checkMaterializationSize({ rows: [{ blob: 'x'.repeat(6 * 1024 * 1024) }] })).toMatchObject({ ok: false, reason: 'too_large' })
  })
})

describe('data-change invalidation', () => {
  const datasets = [
    { id: 'sales.orders', entityType: 'sales:sales_order', joins: [{ id: 'customer', dataset: 'customers.companies' }] },
    { id: 'customers.companies', entityType: 'customers:customer_company_profile' },
    { id: 'catalog.products', entityType: 'catalog:catalog_product' },
  ] as unknown as Dataset[]

  it('parses <module>.<entity>.<action> data events only', () => {
    expect(parseDataChangeEvent('sales.order.updated')).toEqual({ module: 'sales', entity: 'order' })
    expect(parseDataChangeEvent('sales.order_line.created')).toEqual({ module: 'sales', entity: 'order_line' })
    expect(parseDataChangeEvent('sales.order.shipped')).toBeNull()
    expect(parseDataChangeEvent('reports.report.updated')).toBeNull()
    expect(parseDataChangeEvent('query_index.doc.updated')).toBeNull()
  })

  it('matches the primary entity (module prefix dropped from event entity)', () => {
    expect(datasetsAffectedByEvent('sales.order.updated', datasets).map((d) => d.id)).toEqual(['sales.orders'])
    expect(datasetsAffectedByEvent('catalog.product.deleted', datasets).map((d) => d.id)).toEqual(['catalog.products'])
  })

  it('matches datasets that join the changed entity', () => {
    const affected = datasetsAffectedByEvent('customers.customer_company_profile.updated', datasets).map((d) => d.id)
    expect(affected.sort()).toEqual(['customers.companies', 'sales.orders'])
  })

  it('ignores unrelated modules', () => {
    expect(datasetsAffectedByEvent('auth.user.updated', datasets)).toEqual([])
  })

  it('debounces per key: leading run, one trailing run per window', async () => {
    jest.useFakeTimers()
    try {
      let clock = 0
      const debouncer = createDebouncer(30_000, () => clock)
      const calls: string[] = []
      debouncer.trigger('t1', () => {
        calls.push('a')
      })
      debouncer.trigger('t1', () => {
        calls.push('b')
      })
      debouncer.trigger('t1', () => {
        calls.push('c')
      })
      debouncer.trigger('t2', () => {
        calls.push('other')
      })
      await Promise.resolve()
      await Promise.resolve()
      expect(calls).toEqual(['a', 'other'])
      expect(debouncer.pending()).toBe(1)
      clock = 30_000
      jest.advanceTimersByTime(30_000)
      await Promise.resolve()
      await Promise.resolve()
      expect(calls).toEqual(['a', 'other', 'c'])
      debouncer.clear()
    } finally {
      jest.useRealTimers()
    }
  })
})
