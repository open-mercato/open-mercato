import test from 'node:test'
import assert from 'node:assert/strict'
import { isHeadersTimeout } from '../../perf/scripts/lib/http.mjs'

test('recognizes the fetch error raised when no response headers arrive in time', () => {
  const error = new TypeError('fetch failed', { cause: Object.assign(new Error('Headers Timeout Error'), { code: 'UND_ERR_HEADERS_TIMEOUT' }) })
  assert.equal(isHeadersTimeout(error), true)
})

test('keeps other request failures fatal', () => {
  const refused = new TypeError('fetch failed', { cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) })
  assert.equal(isHeadersTimeout(refused), false)
  assert.equal(isHeadersTimeout(new Error('fetch failed')), false)
  assert.equal(isHeadersTimeout(undefined), false)
})
