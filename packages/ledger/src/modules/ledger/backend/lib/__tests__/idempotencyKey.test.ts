/**
 * @jest-environment jsdom
 */
const apiCallMock = jest.fn()
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({ apiCall: (...args: unknown[]) => apiCallMock(...args) }))

import {
  acquireIdempotencyKey,
  intentDigest,
  readIdempotencyErrorCode,
  readIdempotencyErrorCodeFromError,
  releaseIdempotencyKey,
  settlesIntent,
} from '../idempotencyKey'

beforeEach(() => {
  apiCallMock.mockReset()
  apiCallMock.mockResolvedValue({ ok: true, status: 200, result: { epoch: '3', issueDate: '2026-11-30' } })
  window.localStorage.clear()
  releaseIdempotencyKey('ledger.accounts.create')
})

describe('acquireIdempotencyKey', () => {
  it('mints <epoch>.<issue date>.<128-bit random> from GET /api/ledger/idempotency', async () => {
    const key = await acquireIdempotencyKey('ledger.accounts.create', { number: '101-1' })
    expect(key).toMatch(/^3\.2026-11-30\.[A-Za-z0-9_-]{22}$/)
    expect(apiCallMock).toHaveBeenCalledWith('/api/ledger/idempotency')
  })

  it('reuses the saved key for the same payload (key order ignored) and saves it before use', async () => {
    const first = await acquireIdempotencyKey('ledger.accounts.create', { number: '101-1', accountTypeId: 'x' })
    expect(window.localStorage.getItem('om.ledger.idempotency.ledger.accounts.create')).toContain(first)
    const again = await acquireIdempotencyKey('ledger.accounts.create', { accountTypeId: 'x', number: '101-1' })
    expect(again).toBe(first)
    expect(apiCallMock).toHaveBeenCalledTimes(1)
  })

  it('mints a new key for another payload or after release', async () => {
    const first = await acquireIdempotencyKey('ledger.accounts.create', { number: '101-1' })
    expect(await acquireIdempotencyKey('ledger.accounts.create', { number: '101-2' })).not.toBe(first)
    releaseIdempotencyKey('ledger.accounts.create')
    expect(window.localStorage.getItem('om.ledger.idempotency.ledger.accounts.create')).toBeNull()
  })

  it('fails without parameters instead of sending a request without a key', async () => {
    apiCallMock.mockResolvedValue({ ok: false, status: 403, result: null })
    await expect(acquireIdempotencyKey('ledger.accounts.create', {})).rejects.toThrow('[internal]')
  })
})

describe('intentDigest', () => {
  it('orders keys by UTF-16 code units, not by locale, so a saved key matches in every browser', () => {
    expect(intentDigest({ b: 5, 'é': 6, Z: 2, a: 4, _: 3, B: 1, nested: { y: 1, X: 2 } })).toBe(
      '{"B":1,"Z":2,"_":3,"a":4,"b":5,"nested":{"X":2,"y":1},"é":6}',
    )
  })
})

describe('settlesIntent and error codes', () => {
  it('releases on 2xx and on 4xx except outcome-unknown; keeps on 5xx', () => {
    expect(settlesIntent(201, null)).toBe(true)
    expect(settlesIntent(409, null)).toBe(true)
    expect(settlesIntent(409, 'idempotency_key_unverifiable')).toBe(true)
    expect(settlesIntent(503, 'idempotency_outcome_unknown')).toBe(false)
    expect(settlesIntent(500, null)).toBe(false)
  })

  it('reads idempotency codes from bodies and thrown errors only', () => {
    expect(readIdempotencyErrorCode({ error: 'idempotency_key_required' })).toBe('idempotency_key_required')
    expect(readIdempotencyErrorCode({ error: 'An account with this number already exists' })).toBeNull()
    expect(readIdempotencyErrorCodeFromError(Object.assign(new Error('x'), { error: 'idempotency_outcome_unknown' }))).toBe('idempotency_outcome_unknown')
    expect(readIdempotencyErrorCodeFromError(null)).toBeNull()
  })
})
