import { resolveBookingInteractionId, uuidV5 } from '../bookingIdempotency'

const base = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  organizationId: '22222222-2222-4222-8222-222222222222',
  personId: '33333333-3333-4333-8333-333333333333',
  userId: '44444444-4444-4444-8444-444444444444',
  start: new Date('2026-12-22T10:00:00Z'),
  source: 'voice_agent',
}

describe('uuidV5', () => {
  it('matches the RFC 4122 reference vector for the DNS namespace', () => {
    expect(uuidV5('www.example.com', '6ba7b810-9dad-11d1-80b4-00c04fd430c8')).toBe('2ed6657d-e927-568b-95e1-2665a8aea6a2')
  })
})

describe('resolveBookingInteractionId', () => {
  it('is deterministic for the same natural key', () => {
    const first = resolveBookingInteractionId(base)
    const second = resolveBookingInteractionId({ ...base, start: new Date('2026-12-22T11:00:00+01:00') })
    expect(first).toEqual(second)
    expect(first.explicit).toBe(false)
    expect(first.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  })

  it('changes with the start, person, user or source', () => {
    const id = resolveBookingInteractionId(base).id
    expect(resolveBookingInteractionId({ ...base, start: new Date('2026-12-22T10:30:00Z') }).id).not.toBe(id)
    expect(resolveBookingInteractionId({ ...base, source: 'web' }).id).not.toBe(id)
    expect(resolveBookingInteractionId({ ...base, userId: base.personId }).id).not.toBe(id)
  })

  it('prefers an explicit idempotency key, independent of the slot', () => {
    const keyed = resolveBookingInteractionId({ ...base, idempotencyKey: 'call-1234-booking' })
    const moved = resolveBookingInteractionId({ ...base, idempotencyKey: 'call-1234-booking', start: new Date('2026-12-23T10:00:00Z') })
    expect(keyed.explicit).toBe(true)
    expect(keyed.id).toBe(moved.id)
    expect(keyed.id).not.toBe(resolveBookingInteractionId(base).id)
  })

  it('never collides across organizations', () => {
    const other = resolveBookingInteractionId({ ...base, organizationId: '55555555-5555-4555-8555-555555555555', idempotencyKey: 'same-key-123' })
    expect(other.id).not.toBe(resolveBookingInteractionId({ ...base, idempotencyKey: 'same-key-123' }).id)
  })
})
