/** @jest-environment node */

import { serializePromotionListItem } from '../route'

describe('GET /api/promotions list item serialization', () => {
  const baseRow = {
    id: '11111111-1111-4111-8111-111111111111',
    organization_id: '22222222-2222-4222-8222-222222222222',
    tenant_id: '33333333-3333-4333-8333-333333333333',
    name: 'Autumn Sale',
    description: null,
    order: 0,
    active: true,
    cumulative: true,
    tags: [],
    excluded_tags: [],
    exclude_flags: {},
    eligible_currencies: [],
    max_budget: null,
    budget_currency: null,
    rule_group_id: null,
  }

  it('normalizes Postgres space-separated timestamps to UTC ISO-8601 strings', () => {
    const serialized = serializePromotionListItem({
      ...baseRow,
      starts_at: '2026-10-01 00:00:00+00',
      ends_at: '2026-10-31 23:59:59.999+00',
      created_at: '2026-09-15 10:20:30.123456+00',
      updated_at: '2026-09-16 11:22:33.456+00',
    })

    expect(serialized.startsAt).toBe('2026-10-01T00:00:00.000Z')
    expect(serialized.endsAt).toBe('2026-10-31T23:59:59.999Z')
    expect(serialized.createdAt).toBe('2026-09-15T10:20:30.123Z')
    expect(serialized.updatedAt).toBe('2026-09-16T11:22:33.456Z')
  })

  it('normalizes non-UTC Postgres offsets to UTC without calendar day-shift regressions', () => {
    const serialized = serializePromotionListItem({
      ...baseRow,
      starts_at: '2026-09-30 20:00:00-04',
      ends_at: '2026-11-01 00:59:59.999+01',
      created_at: new Date('2026-09-15T10:20:30.000Z'),
      updated_at: '2026-09-16T11:22:33.456Z',
    })

    expect(serialized.startsAt).toBe('2026-10-01T00:00:00.000Z')
    expect(serialized.endsAt).toBe('2026-10-31T23:59:59.999Z')
    expect(serialized.createdAt).toBe('2026-09-15T10:20:30.000Z')
    expect(serialized.updatedAt).toBe('2026-09-16T11:22:33.456Z')
  })

  it('preserves null and rejects invalid window timestamps while keeping raw fallback for audit tokens', () => {
    const serialized = serializePromotionListItem({
      ...baseRow,
      starts_at: null,
      ends_at: 'not-a-date',
      created_at: undefined,
      updated_at: '2026-02-31 23:59:59.999+00',
    })

    expect(serialized.startsAt).toBeNull()
    expect(serialized.endsAt).toBeNull()
    expect(serialized.createdAt).toBeNull()
    expect(serialized.updatedAt).toBe('2026-02-31 23:59:59.999+00')
  })
})
