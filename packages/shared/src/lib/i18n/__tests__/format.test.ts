import { formatMessage } from '../format'

describe('formatMessage', () => {
  const won = '{title} won{value, select, other { ({value})}}.'

  it('keeps the optional part only when its param has a value', () => {
    expect(formatMessage(won, { title: 'Deal', value: 'USD 100' })).toBe('Deal won (USD 100).')
    expect(formatMessage(won, { title: 'Deal', value: 0 })).toBe('Deal won (0).')
    expect(formatMessage(won, { title: 'Deal', value: '' })).toBe('Deal won.')
    expect(formatMessage(won, { title: 'Deal' })).toBe('Deal won.')
  })

  it('does not read placeholders inside a value', () => {
    expect(formatMessage(won, { title: '{value}', value: '{title}' })).toBe('{value} won ({title}).')
  })

  it('replaces both placeholder styles and leaves missing params and other ICU forms as they are', () => {
    expect(formatMessage('{a} {{b}} {c} {{d}}', { a: 1, b: 2 })).toBe('1 2 {c} {{d}}')
    expect(formatMessage('{n, plural, one {day} other {days}}', { n: 1 })).toBe('{n, plural, one {day} other {days}}')
    expect(formatMessage(won)).toBe(won)
  })
})
