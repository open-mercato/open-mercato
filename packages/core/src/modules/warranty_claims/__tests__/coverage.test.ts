import { computeWarrantySnapshot, resolveWarrantyCoverageDecision } from '../lib/coverage'

describe('resolveWarrantyCoverageDecision', () => {
  const AT = new Date('2026-03-01T12:00:00.000Z')

  test('prefers explicit expiry over a shorter derived term and conflicting stored status', () => {
    const purchaseDate = new Date('2025-01-15T00:00:00.000Z')
    const warrantyExpiresAt = new Date('2027-01-15T00:00:00.000Z')

    const decision = resolveWarrantyCoverageDecision(
      {
        purchaseDate,
        warrantyMonths: 1,
        warrantyExpiresAt,
        warrantyStatus: 'out_of_warranty',
      },
      AT,
    )

    expect(decision.status).toBe('in_warranty')
    expect(decision.source).toBe('explicit_expiry')
    expect(decision.warrantyExpiresAt?.toISOString()).toBe('2027-01-15T00:00:00.000Z')
    expect(decision.purchaseDate?.toISOString()).toBe('2025-01-15T00:00:00.000Z')
    expect(decision.warrantyMonths).toBe(1)
    expect(decision.storedStatus).toBe('out_of_warranty')
    expect(decision.evaluatedAt.toISOString()).toBe('2026-03-01T12:00:00.000Z')
  })

  test('prefers explicit shortened expiry over a longer derived term and stale in_warranty status', () => {
    const decision = resolveWarrantyCoverageDecision(
      {
        purchaseDate: new Date('2025-01-15T00:00:00.000Z'),
        warrantyMonths: 24,
        warrantyExpiresAt: new Date('2025-06-15T00:00:00.000Z'),
        warrantyStatus: 'in_warranty',
      },
      AT,
    )

    expect(decision.status).toBe('out_of_warranty')
    expect(decision.source).toBe('explicit_expiry')
    expect(decision.warrantyExpiresAt?.toISOString()).toBe('2025-06-15T00:00:00.000Z')
    expect(decision.storedStatus).toBe('in_warranty')
  })

  test('uses explicit expiry even when purchase date and term are missing', () => {
    const decision = resolveWarrantyCoverageDecision(
      {
        purchaseDate: null,
        warrantyMonths: null,
        warrantyExpiresAt: '2027-06-30T00:00:00.000Z',
        warrantyStatus: 'unknown',
      },
      AT,
    )

    expect(decision.status).toBe('in_warranty')
    expect(decision.source).toBe('explicit_expiry')
    expect(decision.purchaseDate).toBeNull()
    expect(decision.warrantyMonths).toBeNull()
    expect(decision.warrantyExpiresAt?.toISOString()).toBe('2027-06-30T00:00:00.000Z')
    expect(decision.storedStatus).toBe('unknown')
  })

  test('derives expiry from purchase date and warranty months when explicit expiry is absent', () => {
    const before = resolveWarrantyCoverageDecision(
      {
        purchaseDate: new Date('2025-01-15T00:00:00.000Z'),
        warrantyMonths: 24,
        warrantyExpiresAt: null,
        warrantyStatus: 'out_of_warranty',
      },
      AT,
    )
    const after = resolveWarrantyCoverageDecision(
      {
        purchaseDate: new Date('2025-01-15T00:00:00.000Z'),
        warrantyMonths: 24,
        warrantyExpiresAt: null,
        warrantyStatus: 'in_warranty',
      },
      new Date('2027-01-16T00:00:00.000Z'),
    )

    expect(before.status).toBe('in_warranty')
    expect(before.source).toBe('derived_term')
    expect(before.warrantyExpiresAt?.toISOString()).toBe('2027-01-15T00:00:00.000Z')
    expect(before.storedStatus).toBe('out_of_warranty')

    expect(after.status).toBe('out_of_warranty')
    expect(after.source).toBe('derived_term')
    expect(after.storedStatus).toBe('in_warranty')
  })

  test('applies inclusive exact-timestamp boundary on the expiry instant', () => {
    const expiry = new Date('2026-03-01T12:00:00.000Z')

    expect(
      resolveWarrantyCoverageDecision({ warrantyExpiresAt: expiry }, new Date('2026-03-01T11:59:59.999Z')).status,
    ).toBe('in_warranty')
    expect(
      resolveWarrantyCoverageDecision({ warrantyExpiresAt: expiry }, new Date('2026-03-01T12:00:00.000Z')).status,
    ).toBe('in_warranty')
    expect(
      resolveWarrantyCoverageDecision({ warrantyExpiresAt: expiry }, new Date('2026-03-01T12:00:00.001Z')).status,
    ).toBe('out_of_warranty')
  })

  test('falls back to stored manual status when no valid expiry can be determined', () => {
    const inWarranty = resolveWarrantyCoverageDecision(
      { purchaseDate: null, warrantyMonths: null, warrantyExpiresAt: null, warrantyStatus: 'in_warranty' },
      AT,
    )
    const outOfWarranty = resolveWarrantyCoverageDecision(
      { purchaseDate: null, warrantyMonths: null, warrantyExpiresAt: null, warrantyStatus: 'out_of_warranty' },
      AT,
    )

    expect(inWarranty).toMatchObject({
      status: 'in_warranty',
      source: 'stored_status',
      warrantyExpiresAt: null,
      storedStatus: 'in_warranty',
    })
    expect(outOfWarranty).toMatchObject({
      status: 'out_of_warranty',
      source: 'stored_status',
      warrantyExpiresAt: null,
      storedStatus: 'out_of_warranty',
    })
  })

  test('returns unknown for missing, corrupt, or negative term facts without stored status', () => {
    expect(resolveWarrantyCoverageDecision({}, AT)).toMatchObject({
      status: 'unknown',
      source: 'missing',
      warrantyExpiresAt: null,
      storedStatus: 'unknown',
    })
    expect(
      resolveWarrantyCoverageDecision(
        { purchaseDate: new Date('not-a-date'), warrantyMonths: 12, warrantyExpiresAt: new Date('bad') },
        AT,
      ),
    ).toMatchObject({
      status: 'unknown',
      source: 'missing',
      purchaseDate: null,
      warrantyExpiresAt: null,
    })
    expect(
      resolveWarrantyCoverageDecision(
        { purchaseDate: new Date('2025-01-15T00:00:00.000Z'), warrantyMonths: -6 },
        AT,
      ),
    ).toMatchObject({
      status: 'unknown',
      source: 'missing',
      warrantyMonths: null,
      warrantyExpiresAt: null,
    })
    expect(
      resolveWarrantyCoverageDecision(
        { purchaseDate: new Date('2025-01-15T00:00:00.000Z'), warrantyMonths: 1.5 },
        AT,
      ),
    ).toMatchObject({
      status: 'unknown',
      source: 'missing',
      warrantyMonths: null,
      warrantyExpiresAt: null,
    })
  })

  test('falls back from corrupt explicit expiry to a valid derived term', () => {
    const decision = resolveWarrantyCoverageDecision(
      {
        purchaseDate: new Date('2025-01-15T00:00:00.000Z'),
        warrantyMonths: 24,
        warrantyExpiresAt: new Date('not-a-date'),
      },
      AT,
    )

    expect(decision.source).toBe('derived_term')
    expect(decision.status).toBe('in_warranty')
    expect(decision.warrantyExpiresAt?.toISOString()).toBe('2027-01-15T00:00:00.000Z')
  })

  test('treats zero-month term as expired rather than missing', () => {
    const decision = resolveWarrantyCoverageDecision(
      { purchaseDate: new Date('2025-01-15T00:00:00.000Z'), warrantyMonths: 0 },
      AT,
    )
    const negativeZero = resolveWarrantyCoverageDecision(
      { purchaseDate: new Date('2025-01-15T00:00:00.000Z'), warrantyMonths: -0 },
      AT,
    )

    expect(decision.source).toBe('derived_term')
    expect(decision.status).toBe('out_of_warranty')
    expect(decision.warrantyMonths).toBe(0)
    expect(decision.warrantyExpiresAt?.toISOString()).toBe('2025-01-15T00:00:00.000Z')
    expect(Object.is(negativeZero.warrantyMonths, 0)).toBe(true)
  })

  test('falls through when derived expiry overflows valid Date range', () => {
    const decision = resolveWarrantyCoverageDecision(
      {
        purchaseDate: new Date('2025-01-15T00:00:00.000Z'),
        warrantyMonths: 100_000_000,
        warrantyStatus: 'in_warranty',
      },
      AT,
    )

    expect(decision.source).toBe('stored_status')
    expect(decision.status).toBe('in_warranty')
    expect(decision.warrantyExpiresAt).toBeNull()
  })

  test('clones dates so callers cannot mutate inputs or returned timestamps', () => {
    const purchaseDate = new Date('2025-01-15T00:00:00.000Z')
    const explicitExpiry = new Date('2027-01-15T00:00:00.000Z')
    const evaluatedAt = new Date(AT.getTime())

    const decision = resolveWarrantyCoverageDecision({ purchaseDate, warrantyExpiresAt: explicitExpiry }, evaluatedAt)
    decision.warrantyExpiresAt?.setUTCFullYear(2030)
    decision.purchaseDate?.setUTCFullYear(2020)
    decision.evaluatedAt.setUTCFullYear(2031)

    expect(purchaseDate.toISOString()).toBe('2025-01-15T00:00:00.000Z')
    expect(explicitExpiry.toISOString()).toBe('2027-01-15T00:00:00.000Z')
    expect(evaluatedAt.toISOString()).toBe('2026-03-01T12:00:00.000Z')
  })

  test('throws on an invalid assessment date', () => {
    expect(() => resolveWarrantyCoverageDecision({}, new Date('invalid'))).toThrow(
      '[internal] invalid warranty coverage assessment date',
    )
  })

  test('computeWarrantySnapshot aligns intake snapshot with explicit expiry', () => {
    const snapshot = computeWarrantySnapshot(
      {
        purchaseDate: new Date('2025-01-15T00:00:00.000Z'),
        warrantyMonths: 1,
        warrantyExpiresAt: new Date('2027-01-15T00:00:00.000Z'),
      },
      AT,
    )

    expect(snapshot.warrantyExpiresAt?.toISOString()).toBe('2027-01-15T00:00:00.000Z')
    expect(snapshot.warrantyStatus).toBe('in_warranty')
  })
})
