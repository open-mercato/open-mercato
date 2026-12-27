import { it, expect, jest } from '@jest/globals'
import { canonicalizeSafeIntent, SafeCommandPreconditionError, safeIdentityV1Schema, safeOutcomeV1Schema } from '../safe-recovery-contract'

const identity = {
  protocol: 'command-recovery/v1',
  namespaceId: 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA',
  operationId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  issuanceId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
}

it('canonicalizes normalized intent without discarding null or array order', () => {
  expect(canonicalizeSafeIntent({ before: undefined, rows: [2, 1], nullValue: null, target: { version: '2026-12-18T00:00:00Z', id: 'one' } }))
    .toBe('{"nullValue":null,"rows":[2,1],"target":{"id":"one","version":"2026-12-18T00:00:00Z"}}')
  expect(canonicalizeSafeIntent({ target: { id: 'one', version: '2026-12-18T00:00:00Z' }, rows: [2, 1], nullValue: null })).toBe(canonicalizeSafeIntent({ nullValue: null, rows: [2, 1], target: { version: '2026-12-18T00:00:00Z', id: 'one' } }))
})

it('preserves canonical bytes for UTF16 key order across insertion orders', () => {
  const keys = ['\uffff', '\ud83d\ude00', '\ud800', '\u00e9', 'a', 'Z', '10', '2', '']
  const expected = `{${keys.slice().sort().map((key) => `${JSON.stringify(key)}:${JSON.stringify(key)}`).join(',')}}`
  for (const orderedKeys of [keys, keys.slice().reverse(), keys.slice(3).concat(keys.slice(0, 3))]) {
    expect(canonicalizeSafeIntent(Object.fromEntries(orderedKeys.map((key) => [key, key])))).toBe(expected)
  }
})

it.each([undefined, NaN, Infinity, new Date(), new Map(), () => 1, [undefined], Array(1)])('refuses noncanonical intent rather than hashing a lossy serialization: %p', (value) => {
  expect(() => canonicalizeSafeIntent(value)).toThrow(SafeCommandPreconditionError)
})

it('refuses cycles and accessors without invoking user code', () => {
  const cyclic: Record<string, unknown> = {}
  cyclic.self = cyclic
  expect(() => canonicalizeSafeIntent(cyclic)).toThrow(SafeCommandPreconditionError)
  const read = jest.fn(() => 'secret')
  const input = Object.defineProperty({}, 'token', { get: read, enumerable: true })
  expect(() => canonicalizeSafeIntent(input)).toThrow(SafeCommandPreconditionError)
  expect(read).not.toHaveBeenCalled()
})

it('requires separate structured issuance and preserves opaque rollback revision', () => {
  const normalized = safeIdentityV1Schema.parse(identity)
  expect(normalized.namespaceId).toBe(identity.namespaceId.toLowerCase())
  expect(safeIdentityV1Schema.safeParse({ ...identity, protocol: 'legacy' }).success).toBe(false)
  expect(safeOutcomeV1Schema.safeParse({ kind: 'rolled_back', identity, attempt: 1, proofId: 'proof' }).success).toBe(false)
  expect(safeOutcomeV1Schema.parse({ kind: 'rolled_back', identity, attempt: 1, proofId: 'proof', expectedRevision: 'opaque-revision' })).toMatchObject({ expectedRevision: 'opaque-revision' })
})

it.each([
  ['unsupported_ambient', 409, 'COMMAND_RECOVERY_UNSUPPORTED'],
  ['historical_key_missing', 503, 'COMMAND_RECOVERY_UNAVAILABLE'],
  ['namespace_retired', 410, 'COMMAND_NAMESPACE_RETIRED'],
] as const)('keeps pre-acquisition refusal distinct for %s', (reason, status, code) => {
  const error = new SafeCommandPreconditionError(reason)
  expect(error).toMatchObject({ status, code, mutationStarted: false })
})

it('refuses array properties that ordinary JSON serialization would silently discard', () => {
  const input = Object.assign([1], { purpose: 'different intent' })
  expect(() => canonicalizeSafeIntent(input)).toThrow(SafeCommandPreconditionError)
})
