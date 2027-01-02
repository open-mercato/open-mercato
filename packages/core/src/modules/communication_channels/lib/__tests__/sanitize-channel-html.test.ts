import { MAX_INBOUND_EMAIL_HTML_BODY_CHARS } from '../inbound-html-bounds'
import { sanitizeChannelHtml } from '../sanitize-channel-html'

describe('sanitizeChannelHtml', () => {
  it('returns empty string for empty input', () => {
    expect(sanitizeChannelHtml('')).toBe('')
  })

  it('strips <script> tags entirely', () => {
    const out = sanitizeChannelHtml('<p>Hello</p><script>alert(1)</script><p>World</p>')
    expect(out).not.toMatch(/<script/i)
    expect(out).not.toMatch(/alert/)
    expect(out).toMatch(/Hello/)
    expect(out).toMatch(/World/)
  })

  it('strips event-handler attributes (onerror, onclick, etc.)', () => {
    const out = sanitizeChannelHtml('<img src="x.png" onerror="alert(1)" onclick="alert(2)" />')
    expect(out).not.toMatch(/onerror/i)
    expect(out).not.toMatch(/onclick/i)
    expect(out).not.toMatch(/alert/)
    expect(out).toMatch(/<img/i)
    expect(out).not.toMatch(/\ssrc=/)
  })

  it('strips javascript: URLs from href', () => {
    const out = sanitizeChannelHtml('<a href="javascript:alert(1)">link</a>')
    expect(out).not.toMatch(/javascript:/i)
    expect(out).toMatch(/>link</)
  })

  it('strips data:text/html URLs from href', () => {
    const out = sanitizeChannelHtml('<a href="data:text/html,<script>alert(1)</script>">x</a>')
    expect(out).not.toMatch(/data:text\/html/i)
    expect(out).not.toMatch(/<script/i)
  })

  it('preserves data:image/png base64 URLs in <img src>', () => {
    const tinyPng = 'data:image/png;base64,iVBORw0KGgo='
    const out = sanitizeChannelHtml(`<img src="${tinyPng}" alt="x" />`)
    expect(out).toMatch(/data:image\/png;base64,iVBORw0KGgo=/)
    expect(out).toMatch(/alt="x"/)
  })

  it('preserves data:image/jpeg base64 URLs in <img src>', () => {
    const tinyJpg = 'data:image/jpeg;base64,/9j/4AAQSkZJRg=='
    const out = sanitizeChannelHtml(`<img src="${tinyJpg}" />`)
    expect(out).toMatch(/data:image\/jpeg;base64,/)
  })

  it.each([
    ['https://sender.example/pixel.gif?open=1&reader=2', 'https://sender.example/pixel.gif?open=1&amp;reader=2'],
    ['http://sender.example/pixel.gif', 'http://sender.example/pixel.gif'],
    ['HTTPS://sender.example/pixel.gif', 'https://sender.example/pixel.gif'],
    ['//sender.example/pixel.gif', 'https://sender.example/pixel.gif'],
  ])('defers remote image source %s without an active src', (source, deferredSource) => {
    const out = sanitizeChannelHtml(`<img src="${source}" alt="Sender image" srcset="https://other.example/pixel.gif 2x" />`)
    expect(out).toContain(`data-channel-remote-src="${deferredSource}"`)
    expect(out).not.toMatch(/\ssrc=/)
    expect(out).not.toContain('srcset=')
    expect(out).toContain('alt="Sender image"')
  })

  it.each(['pixel.gif', '/pixel.gif', 'cid:attachment', 'javascript:alert(1)', 'file:///pixel.gif'])('blocks uncontrolled image source %s', (source) => {
    const out = sanitizeChannelHtml(`<img src="${source}" />`)
    expect(out).not.toMatch(/\ssrc=/)
    expect(out).not.toContain('data-channel-remote-src=')
  })

  it('discards sender-supplied deferred sources', () => {
    const out = sanitizeChannelHtml('<img data-channel-remote-src="https://forged.example/pixel.gif" />')
    expect(out).not.toContain('forged.example')
  })

  it('derives the deferred source only from the validated image source', () => {
    const out = sanitizeChannelHtml('<img src="https://sender.example/pixel.gif" data-channel-remote-src="javascript:alert(1)" />')
    expect(out).toContain('data-channel-remote-src="https://sender.example/pixel.gif"')
    expect(out).not.toContain('javascript:')
  })

  it.each(['data:image/svg+xml;base64,PHN2Zz4=', 'DATA:text/html;base64,PHNjcmlwdD4='])('strips unsafe embedded image type %s', (source) => {
    expect(sanitizeChannelHtml(`<img src="${source}" />`)).not.toContain('<img')
  })

  it('preserves <a> with safe href (https, mailto, tel)', () => {
    const httpsOut = sanitizeChannelHtml('<a href="https://example.com">x</a>')
    expect(httpsOut).toMatch(/href="https:\/\/example\.com"/)

    const mailtoOut = sanitizeChannelHtml('<a href="mailto:foo@bar.com">x</a>')
    expect(mailtoOut).toMatch(/href="mailto:foo@bar\.com"/)

    const telOut = sanitizeChannelHtml('<a href="tel:+14155551234">x</a>')
    expect(telOut).toMatch(/href="tel:\+14155551234"/)
  })

  it('preserves <table> structure for email layouts', () => {
    const html = '<table><thead><tr><th>A</th></tr></thead><tbody><tr><td>1</td></tr></tbody></table>'
    const out = sanitizeChannelHtml(html)
    expect(out).toMatch(/<table/i)
    expect(out).toMatch(/<thead/i)
    expect(out).toMatch(/<tbody/i)
    expect(out).toMatch(/<th[^>]*>A<\/th>/)
    expect(out).toMatch(/<td[^>]*>1<\/td>/)
  })

  it('removes <iframe> tags', () => {
    const out = sanitizeChannelHtml('<p>hi</p><iframe src="https://evil.com"></iframe>')
    expect(out).not.toMatch(/<iframe/i)
    expect(out).toMatch(/hi/)
  })

  it('removes <form>, <input>, <button> tags (avoid injecting forms into the inbox)', () => {
    const out = sanitizeChannelHtml('<form><input type="text"/><button>x</button></form>')
    expect(out).not.toMatch(/<form/i)
    expect(out).not.toMatch(/<input/i)
    expect(out).not.toMatch(/<button/i)
  })

  it('preserves <strong>, <em>, <a> for basic typography', () => {
    const out = sanitizeChannelHtml('<p><strong>bold</strong> and <em>italic</em></p>')
    expect(out).toMatch(/<strong>bold<\/strong>/)
    expect(out).toMatch(/<em>italic<\/em>/)
  })

  it('strips sender-supplied classes while preserving allowed formatting and attributes', () => {
    const html = [
      '<p class="email-body greeting" style="color:red">Hello</p>',
      '<a class="email-link" href="https://example.com">Read more</a>',
      '<img class="email-image" alt="Logo" src="data:image/png;base64,iVBORw0KGgo=" />',
    ].join('')
    const out = sanitizeChannelHtml(html)

    expect(out).not.toMatch(/\sclass=/i)
    expect(out).toContain('<p style="color:red">Hello</p>')
    expect(out).toContain('<a href="https://example.com">Read more</a>')
    expect(out).toContain('alt="Logo"')
    expect(out).toContain('src="data:image/png;base64,iVBORw0KGgo="')
  })

  it('keeps safe color/background-color style values', () => {
    const hex = sanitizeChannelHtml('<p style="color:#ff0000;background-color:#0a0">hi</p>')
    expect(hex).toMatch(/color:#ff0000/)
    expect(hex).toMatch(/background-color:#0a0/)

    const rgb = sanitizeChannelHtml('<p style="color:rgb(10, 20, 30)">hi</p>')
    expect(rgb).toMatch(/color:rgb\(10, 20, 30\)/)

    const rgba = sanitizeChannelHtml('<p style="background-color:rgba( 10, 20, 30, 0.5 )">hi</p>')
    expect(rgba).toMatch(/background-color:rgba\( 10, 20, 30, 0\.5 \)/)

    const hsl = sanitizeChannelHtml('<p style="color:hsl(120, 100%, 50%)">hi</p>')
    expect(hsl).toMatch(/color:hsl\(120, 100%, 50%\)/)

    const hsla = sanitizeChannelHtml('<p style="background-color:hsla(120, 100%, 50%, 0.25)">hi</p>')
    expect(hsla).toMatch(/background-color:hsla\(120, 100%, 50%, 0\.25\)/)

    const named = sanitizeChannelHtml('<span style="color:red">hi</span>')
    expect(named).toMatch(/color:red/)
  })

  it('rejects overlong color function and named color values without quadratic backtracking (#14950)', () => {
    const longSpaces = ' '.repeat(100_000)
    const adversarialCases = [
      `<p style="color:rgb(${longSpaces}">rgb-unclosed</p>`,
      `<p style="background-color:rgba(${longSpaces}x">rgba-unclosed</p>`,
      `<p style="color:hsl(${longSpaces}">hsl-unclosed</p>`,
      `<p style="background-color:hsla(${longSpaces}x">hsla-unclosed</p>`,
      `<p style="color:rgb(${'1,'.repeat(40)}1)">rgb-over-64</p>`,
      `<p style="color:hsl(${'1,'.repeat(40)}1)">hsl-over-64</p>`,
      `<p style="color:${'a'.repeat(100_000)}">named-overlong</p>`,
    ]

    for (const html of adversarialCases) {
      const startMs = performance.now()
      const sanitized = sanitizeChannelHtml(html)
      const elapsedMs = performance.now() - startMs

      expect(elapsedMs).toBeLessThan(500)
      expect(sanitized).not.toContain('style=')
    }
    expect(sanitizeChannelHtml(adversarialCases[0])).toBe('<p>rgb-unclosed</p>')
    expect(sanitizeChannelHtml(adversarialCases[2])).toBe('<p>hsl-unclosed</p>')
  })

  it('bounds oversized legacy HTML input before sanitization (#14950)', () => {
    const oversized = `<p>Start</p><p>${'x'.repeat(MAX_INBOUND_EMAIL_HTML_BODY_CHARS + 8_192)}</p><p>TAIL-BEYOND-CAP</p>`
    const startMs = performance.now()
    const sanitized = sanitizeChannelHtml(oversized)
    const elapsedMs = performance.now() - startMs

    expect(elapsedMs).toBeLessThan(500)
    expect(sanitized).toContain('<p>Start</p>')
    expect(sanitized).not.toContain('TAIL-BEYOND-CAP')
    expect(sanitized.length).toBeLessThanOrEqual(MAX_INBOUND_EMAIL_HTML_BODY_CHARS + 16)
  })

  it.each([
    ['font-size', '125%', '500%'],
    ['font-size', '2.5em', '5em'],
    ['padding', '0 12px 0.5em 4%', '100px'],
    ['padding', '0 12px', '0 12px 50%'],
    ['margin', '.5rem .25% 008px', '5rem'],
    ['border', '1px solid gray', 'solid gray 10px'],
    ['border', '0 solid', '1em solid'],
    ['border-radius', '100%', '101%'],
  ])('keeps bounded %s values and discards out-of-range declarations', (property, allowed, rejected) => {
    expect(sanitizeChannelHtml(`<p style="${property}:${allowed}">Hello</p>`))
      .toBe(`<p style="${property}:${allowed}">Hello</p>`)
    expect(sanitizeChannelHtml(`<p style="${property}:${rejected};color:blue">Hello</p>`))
      .toBe('<p style="color:blue">Hello</p>')
  })

  it('strips CSS url() beacons from color/background-color', () => {
    const out = sanitizeChannelHtml(
      '<p style="background-color:url(\'https://evil.com/pixel.gif\')">hi</p>',
    )
    expect(out).not.toMatch(/url\(/i)
    expect(out).not.toMatch(/evil\.com/i)
    expect(out).toMatch(/hi/)
  })

  it('strips legacy CSS expression() from color/background-color', () => {
    const out = sanitizeChannelHtml('<p style="color:expression(alert(1))">hi</p>')
    expect(out).not.toMatch(/expression\(/i)
    expect(out).not.toMatch(/alert/)
    expect(out).toMatch(/hi/)
  })

  it('keeps display:none so the hidden thread-token footer stays hidden', () => {
    const out = sanitizeChannelHtml('<span style="display:none">[OM:om_token]</span>')
    expect(out).toMatch(/display:none/)
    expect(out).toMatch(/\[OM:om_token\]/)
  })

  it('strips display values other than none', () => {
    const block = sanitizeChannelHtml('<span style="display:block">x</span>')
    expect(block).not.toMatch(/display:block/)
    const flex = sanitizeChannelHtml('<span style="display:flex">x</span>')
    expect(flex).not.toMatch(/display:flex/)
  })
})
