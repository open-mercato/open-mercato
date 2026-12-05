import {
  DEFAULT_NEXT_KEEP_ALIVE_TIMEOUT_MS,
  buildNextStartArgs,
  resolveNextKeepAliveTimeoutMs,
} from '../next-start-args'

const nextBinary = '/app/node_modules/next/dist/bin/next'

describe('next start arguments', () => {
  it('keeps idle connections longer than common proxy idle timeouts by default', () => {
    expect(DEFAULT_NEXT_KEEP_ALIVE_TIMEOUT_MS).toBe(65_000)
    expect(buildNextStartArgs(nextBinary, {})).toEqual([nextBinary, 'start', '--keepAliveTimeout', '65000'])
  })

  it('uses a valid override from OM_SERVER_KEEP_ALIVE_TIMEOUT_MS', () => {
    expect(buildNextStartArgs(nextBinary, { OM_SERVER_KEEP_ALIVE_TIMEOUT_MS: '120000' })).toEqual([
      nextBinary,
      'start',
      '--keepAliveTimeout',
      '120000',
    ])
    expect(resolveNextKeepAliveTimeoutMs({ OM_SERVER_KEEP_ALIVE_TIMEOUT_MS: ' 75000.9 ' })).toBe(75_000)
  })

  it('caps huge overrides at the Node timer maximum instead of emitting exponent notation', () => {
    expect(buildNextStartArgs(nextBinary, { OM_SERVER_KEEP_ALIVE_TIMEOUT_MS: '1e21' })).toEqual([
      nextBinary,
      'start',
      '--keepAliveTimeout',
      '2147483647',
    ])
  })

  it.each(['', '   ', '0', '-1', '0.5', 'abc', 'Infinity', 'NaN'])(
    'falls back to the default for %p',
    (value) => {
      expect(resolveNextKeepAliveTimeoutMs({ OM_SERVER_KEEP_ALIVE_TIMEOUT_MS: value })).toBe(
        DEFAULT_NEXT_KEEP_ALIVE_TIMEOUT_MS,
      )
    },
  )
})
