import { ADAPTIVE_CARD_MAX_BYTES, buildAdaptiveCard, escapeCardMarkdown, sanitizeCardHref } from '../adaptive-card'

describe('adaptive-card', () => {
  it('builds a v1.5 card with title, body and link action', () => {
    const card = buildAdaptiveCard({ title: 'Order *1*', body: 'Hello', linkHref: 'https://example.com/a?b=1', linkLabel: 'View' })
    expect(card.type).toBe('AdaptiveCard')
    expect(card.version).toBe('1.5')
    expect(card.body[0]).toMatchObject({ type: 'TextBlock', text: 'Order \\*1\\*', weight: 'Bolder' })
    expect(card.body[1]).toMatchObject({ type: 'TextBlock', text: 'Hello' })
    expect(card.actions).toEqual([{ type: 'Action.OpenUrl', title: 'View', url: 'https://example.com/a?b=1' }])
    expect(JSON.stringify(card)).not.toContain('"msteams"')
  })

  it('omits body block and actions when absent', () => {
    const card = buildAdaptiveCard({ title: 't' })
    expect(card.body).toHaveLength(1)
    expect(card.actions).toBeUndefined()
  })

  it.each(['javascript:alert(1)', 'data:text/html,x', 'file:///etc/passwd', '/relative', 'ftp://x.test', '', '   '])(
    'drops unsafe href %p',
    (href) => {
      expect(sanitizeCardHref(href)).toBeNull()
      expect(buildAdaptiveCard({ title: 't', linkHref: href }).actions).toBeUndefined()
    },
  )

  it('allows http and https only', () => {
    expect(sanitizeCardHref('http://example.com')).toBe('http://example.com/')
    expect(sanitizeCardHref(' https://example.com/x ')).toBe('https://example.com/x')
  })

  it('escapes markdown specials', () => {
    expect(escapeCardMarkdown('[a](b) _x_ `c`')).toBe('\\[a\\]\\(b\\) \\_x\\_ \\`c\\`')
  })

  it('truncates a huge body deterministically below the size limit', () => {
    const input = { title: 'Big', body: 'ab*'.repeat(500_000), linkHref: 'https://example.com' }
    const card = buildAdaptiveCard(input)
    const size = Buffer.byteLength(JSON.stringify(card), 'utf8')
    expect(size).toBeLessThan(ADAPTIVE_CARD_MAX_BYTES)
    const text = (card.body[1] as { text: string }).text
    expect(text.endsWith('…')).toBe(true)
    expect(buildAdaptiveCard(input)).toEqual(card)
  })

  it('does not split surrogate pairs and handles multibyte bodies', () => {
    const card = buildAdaptiveCard({ title: 'T', body: '😀'.repeat(100_000) })
    expect(Buffer.byteLength(JSON.stringify(card), 'utf8')).toBeLessThan(ADAPTIVE_CARD_MAX_BYTES)
    expect(JSON.stringify(card)).not.toMatch(/\\ud[89ab]/i)
  })

  it('truncates an overlong title', () => {
    const card = buildAdaptiveCard({ title: 'x'.repeat(5000) })
    expect((card.body[0] as { text: string }).text.length).toBeLessThanOrEqual(300)
  })
})
