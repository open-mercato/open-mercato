import { DEAL_TYPE_DEFAULTS, normalizeDealTypeToken } from '../dealTypeConstants'

describe('normalizeDealTypeToken', () => {
  it.each<[string, string | null]>([
    ['', null],
    [' \t\n ', null],
    ['  UpSell  ', 'UpSell'],
    [' a,b ', 'a,b'],
    ['none', 'none'],
    [` ${'x'.repeat(150)} `, 'x'.repeat(150)],
  ])('normalizes %j to %j', (input, token) => {
    expect(normalizeDealTypeToken(input)).toEqual({ ok: true, token })
  })

  it('rejects a token longer than 150 or containing a NUL', () => {
    expect(normalizeDealTypeToken('x'.repeat(151))).toEqual({ ok: false, reason: 'too_long' })
    expect(normalizeDealTypeToken('up\u0000sell')).toEqual({ ok: false, reason: 'nul' })
  })

  it('defines the default tokens and their dictionary appearance', () => {
    expect(DEAL_TYPE_DEFAULTS.map(({ value, icon }) => [value, icon])).toEqual([
      ['new_business', 'lucide:sparkles'],
      ['upsell', 'lucide:trending-up'],
      ['cross_sell', 'lucide:shuffle'],
      ['renewal', 'lucide:refresh-cw'],
    ])
    for (const { color } of DEAL_TYPE_DEFAULTS) expect(color).toMatch(/^#[a-f0-9]{6}$/i)
  })
})
