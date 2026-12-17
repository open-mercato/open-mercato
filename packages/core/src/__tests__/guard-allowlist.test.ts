import { assertGuardAllowlist } from '../../../../scripts/lib/guard-allowlist.cjs'

describe('guard allowlist', () => {
  const entries: [string, { reason: string; issue?: string }][] = [
    ['permanent.ts', { reason: 'Permanent exemption' }],
    ['deferred.ts', { reason: 'Migration deferred', issue: '#123' }],
  ]

  it('accepts a matching ceiling and a valid tracking issue', () => {
    expect(() => assertGuardAllowlist('example', 2, entries)).not.toThrow()
  })

  it('rejects additions without an explicit ceiling change', () => {
    expect(() => assertGuardAllowlist('example', 1, entries)).toThrow('exceeding the ceiling of 1')
  })

  it('requires lowering the ceiling after an exemption is removed', () => {
    expect(() => assertGuardAllowlist('example', 3, entries)).toThrow('Lower the ceiling to 2')
  })

  it.each([undefined, '123', '#0', '#123 trailing', '#123\n'])(
    'rejects an invalid tracking issue (%s) for a follow-up',
    (issue) => {
      expect(() => assertGuardAllowlist('example', 1, [
        ['follow-up.ts', { reason: 'FOLLOW-UP: review this decision', issue }],
      ])).toThrow('follow-up.ts needs a tracking issue in #123 format')
    },
  )

  it('rejects a deferred entry without a tracking issue', () => {
    expect(() => assertGuardAllowlist('example', 1, [
      ['deferred.ts', { reason: 'Migration deferred' }],
    ])).toThrow('deferred.ts needs a tracking issue in #123 format')
  })
})
