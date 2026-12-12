/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { render } from '@testing-library/react'
import { RestrictedMarkdown, parseRestrictedMarkdown } from '../runtime/core/restricted-markdown'

describe('restricted markdown', () => {
  it('parses bold, code and links', () => {
    expect(parseRestrictedMarkdown('a **b** `c` [d](https://example.com/x) [e](/people)')).toEqual([
      { type: 'text', text: 'a ' },
      { type: 'bold', text: 'b' },
      { type: 'text', text: ' ' },
      { type: 'code', text: 'c' },
      { type: 'text', text: ' ' },
      { type: 'link', text: 'd', href: 'https://example.com/x', external: true },
      { type: 'text', text: ' ' },
      { type: 'link', text: 'e', href: '/people', external: false },
    ])
  })

  it('renders safe link attributes', () => {
    const { container } = render(<RestrictedMarkdown source="[x](https://example.com)" />)
    const link = container.querySelector('a')
    expect(link?.getAttribute('rel')).toBe('noopener noreferrer')
    expect(link?.getAttribute('target')).toBe('_blank')
  })

  it.each([
    '[x](javascript:alert(1))',
    '[x](JaVaScRiPt:alert(1))',
    '[x](//evil.example.com)',
    '[x](http://example.com)',
    '[x](data:text/html,hi)',
    '[x](\\evil)',
  ])('does not create a link for %s', (source) => {
    const { container } = render(<RestrictedMarkdown source={source} />)
    expect(container.querySelector('a')).toBeNull()
    expect(container.textContent).toBe(source)
  })

  it('keeps HTML as literal text', () => {
    const source = '<img src=x onerror=alert(1)> <script>alert(1)</script>'
    const { container } = render(<RestrictedMarkdown source={source} />)
    expect(container.querySelector('img')).toBeNull()
    expect(container.querySelector('script')).toBeNull()
    expect(container.textContent).toBe(source)
  })
})
