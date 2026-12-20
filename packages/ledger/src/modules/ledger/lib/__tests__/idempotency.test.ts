jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback: string) => fallback }),
}))

import crypto from 'node:crypto'
import {
  admitIdempotencyKey,
  canonicalRequestDigest,
  completeIdempotencyReceiptInTransaction,
  decideExistingReceipt,
  getIdempotencyBinding,
  hashIdempotencyKey,
  parseIdempotencyKey,
  type ReceiptRow,
} from '../idempotency'

const RANDOM = 'AbCdEfGhIjKlMnOpQrStUv'

describe('parseIdempotencyKey', () => {
  it('accepts <epoch>.<issue date>.<random> with at least 128 random bits', () => {
    expect(parseIdempotencyKey(`3.2026-11-30.${RANDOM}`)).toEqual({ epoch: '3', issueDate: '2026-11-30', random: RANDOM })
  })

  it.each([
    ['short random part', `1.2026-11-30.${RANDOM.slice(1)}`],
    ['epoch zero', `0.2026-11-30.${RANDOM}`],
    ['impossible date', `1.2026-02-30.${RANDOM}`],
    ['missing segment', `1.${RANDOM}`],
    ['invalid characters', `1.2026-11-30.${RANDOM}+/`],
  ])('rejects %s', (_label, key) => {
    expect(parseIdempotencyKey(key)).toBeNull()
  })

  it('stores only a hash of the key', () => {
    expect(hashIdempotencyKey(`1.2026-11-30.${RANDOM}`)).toMatch(/^[0-9a-f]{64}$/)
  })
})

describe('admitIdempotencyKey', () => {
  const key = (epoch: string, issueDate: string) => ({ epoch, issueDate, random: RANDOM })

  it('admits the current epoch within the 30-day horizon', () => {
    expect(admitIdempotencyKey(key('2', '2026-11-30'), '2', '2026-11-30')).toBe('ok')
    expect(admitIdempotencyKey(key('2', '2026-10-31'), '2', '2026-11-30')).toBe('ok')
  })

  it('refuses a superseded epoch, an issue date beyond 30 days and a date in the future', () => {
    expect(admitIdempotencyKey(key('1', '2026-11-30'), '2', '2026-11-30')).toBe('unverifiable')
    expect(admitIdempotencyKey(key('2', '2026-10-30'), '2', '2026-11-30')).toBe('unverifiable')
    expect(admitIdempotencyKey(key('2', '2026-12-02'), '2', '2026-11-30')).toBe('unverifiable')
  })
})

describe('canonicalRequestDigest', () => {
  it('ignores key order but not values or the operation', () => {
    const left = canonicalRequestDigest('ledger.accounts.create', { number: '101-1', nested: { b: 1, a: 2 } })
    expect(canonicalRequestDigest('ledger.accounts.create', { nested: { a: 2, b: 1 }, number: '101-1' })).toBe(left)
    expect(canonicalRequestDigest('ledger.accounts.create', { number: '101-2', nested: { b: 1, a: 2 } })).not.toBe(left)
    expect(canonicalRequestDigest('ledger.accounts.import_default_chart', { number: '101-1', nested: { b: 1, a: 2 } })).not.toBe(left)
  })

  it('orders keys by UTF-16 code units, not by locale, so the digest is the same in every environment', () => {
    const body = { b: 5, 'é': 6, Z: 2, a: 4, _: 3, B: 1 }
    const expected = crypto
      .createHash('sha256')
      .update('["ledger.accounts.create",{"B":1,"Z":2,"_":3,"a":4,"b":5,"é":6}]')
      .digest('hex')
    expect(canonicalRequestDigest('ledger.accounts.create', body)).toBe(expected)
  })
})

describe('decideExistingReceipt', () => {
  const now = new Date('2026-11-30T12:00:00Z')
  const receipt = (overrides: Partial<ReceiptRow>): ReceiptRow => ({
    id: 'r', request_digest: 'd', status: 'completed', attempt_id: 'a',
    attempt_started_at: '2026-11-30T11:59:50Z', response_status: 201, response_body: { id: 'x' },
    outcome_ref: 'x', reserved_at: '2026-11-30T11:59:50Z', ...overrides,
  })

  it('replays a completed receipt inside the 24-hour window', () => {
    expect(decideExistingReceipt(receipt({}), 'd', now)).toBe('replay')
  })

  it('reports a mismatching payload before anything else', () => {
    expect(decideExistingReceipt(receipt({ status: 'pending' }), 'other', now)).toBe('mismatch')
  })

  it('reports expiry after the window or once the response was swept', () => {
    expect(decideExistingReceipt(receipt({ reserved_at: '2026-11-29T11:59:00Z' }), 'd', now)).toBe('expired')
    expect(decideExistingReceipt(receipt({ response_body: null }), 'd', now)).toBe('expired')
  })

  it('waits for a fresh pending attempt and reclaims one whose lease has passed', () => {
    expect(decideExistingReceipt(receipt({ status: 'pending' }), 'd', now)).toBe('wait')
    expect(decideExistingReceipt(receipt({ status: 'pending', attempt_started_at: '2026-11-30T11:59:00Z' }), 'd', now)).toBe('reclaim')
  })
})

describe('completeIdempotencyReceiptInTransaction', () => {
  it('does nothing for a request without a binding, whatever its headers say', async () => {
    const execute = jest.fn()
    const request = new Request('http://localhost/api/ledger/accounts', {
      method: 'POST',
      headers: { 'Idempotency-Key': `1.2026-11-30.${RANDOM}`, 'x-open-mercato-ledger-idempotency-binding': '{"receiptId":"r"}' },
    })
    expect(getIdempotencyBinding(request)).toBeNull()
    await completeIdempotencyReceiptInTransaction({ execute } as never, request, { status: 201, body: {}, outcomeRef: 'x' })
    expect(execute).not.toHaveBeenCalled()
  })

  const bound = () => {
    const request = new Request('http://localhost/api/ledger/accounts', { method: 'POST' })
    Object.defineProperty(request, Symbol.for('open-mercato.ledger.idempotency-binding'), {
      value: { tenantId: 't', organizationId: 'o', receiptId: 'r', attemptId: 'a', operation: 'ledger.accounts.create' },
    })
    return request
  }

  it('completes the bound receipt with a fenced update', async () => {
    const execute = jest.fn().mockResolvedValue({ affectedRows: 1 })
    await completeIdempotencyReceiptInTransaction({ execute } as never, bound(), { status: 201, body: { id: 'x' }, outcomeRef: 'x' })
    const [sql, params] = execute.mock.calls[0]
    expect(sql).toContain("where id = ? and attempt_id = ? and status = 'pending'")
    expect(params).toEqual([201, '{"id":"x"}', 'x', 'r', 'a', 't', 'o'])
  })

  it('fails the transaction when another attempt reclaimed the reservation', async () => {
    const execute = jest.fn().mockResolvedValue({ affectedRows: 0 })
    await expect(
      completeIdempotencyReceiptInTransaction({ execute } as never, bound(), { status: 201, body: {}, outcomeRef: 'x' }),
    ).rejects.toMatchObject({ status: 503, body: { error: 'idempotency_outcome_unknown' } })
  })
})
