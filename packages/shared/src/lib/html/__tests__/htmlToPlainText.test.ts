import { htmlToPlainText } from '../htmlToPlainText'

describe('htmlToPlainText', () => {
  it('returns an empty string for empty input without invoking the parser', () => {
    expect(htmlToPlainText('')).toBe('')
  })

  it('renders block-level markup as readable prose', () => {
    const html = '<html><body><p>Hello,</p><p>second paragraph.</p></body></html>'

    const text = htmlToPlainText(html)

    expect(text).toContain('Hello,')
    expect(text).toContain('second paragraph.')
    expect(text).not.toContain('<p>')
    expect(text).not.toContain('</body>')
  })

  it('drops script and style content instead of inlining it as text', () => {
    // Email HTML routinely carries a <style> block and a tracking <script>.
    // Rendering either as text is what made ingested bodies unreadable.
    const html = [
      '<!DOCTYPE html><html><head>',
      '<style>body { margin: 0; font-family: Helvetica; }</style>',
      '<script>trackOpen("beacon")</script>',
      '</head><body><p>Visible copy</p></body></html>',
    ].join('')

    const text = htmlToPlainText(html)

    expect(text).toBe('Visible copy')
    expect(text).not.toContain('font-family')
    expect(text).not.toContain('trackOpen')
    expect(text).not.toContain('<!DOCTYPE')
  })

  it('normalizes CRLF and lone CR line endings to LF', () => {
    const text = htmlToPlainText('<pre>first\r\nsecond\rthird</pre>')

    expect(text).not.toContain('\r')
    expect(text).toBe('first\nsecond\nthird')
  })

  it('collapses runs of three or more blank lines down to one', () => {
    const text = htmlToPlainText('<pre>top\n\n\n\n\nbottom</pre>')

    expect(text).toBe('top\n\nbottom')
  })

  it('preserves a single blank line between paragraphs', () => {
    const text = htmlToPlainText('<pre>top\n\nbottom</pre>')

    expect(text).toBe('top\n\nbottom')
  })

  it('trims surrounding whitespace', () => {
    expect(htmlToPlainText('<pre>\n\n  padded  \n\n</pre>')).toBe('padded')
  })

  it('handles deeply nested unclosed tags without overflowing the call stack', () => {
    const html = `<p>start</p>${'<b>'.repeat(10_000)}text`

    const text = htmlToPlainText(html)

    expect(text).toContain('start')
    expect(text).toContain('text')
    expect(text).not.toContain('<b>')
  })

  it('handles 512 KiB of deeply nested tags in linear time without stalling the event loop', () => {
    const html = `<p>start</p>${'<b>'.repeat(170_000)}<p>end &amp; done</p>`
    const startMs = performance.now()

    const text = htmlToPlainText(html)
    const elapsedMs = performance.now() - startMs

    expect(text).toContain('start')
    expect(text).toContain('end & done')
    expect(elapsedMs).toBeLessThan(500)
  })

  it('drops script, style, and comments when falling back to linear extraction on deep nesting', () => {
    const html = [
      '<!-- secret comment -->',
      '<style>body { color: red; }</style>',
      '<script>alert("xss")</script>',
      '<p>Visible</p>',
      '<div>'.repeat(250),
      '<span>Nested &lt;ok&gt;</span>',
    ].join('')

    const text = htmlToPlainText(html)

    expect(text).toContain('Visible')
    expect(text).toContain('Nested <ok>')
    expect(text).not.toContain('secret comment')
    expect(text).not.toContain('color: red')
    expect(text).not.toContain('alert')
  })

  it('does not falsely trigger depth fallback for many unclosed sibling paragraphs or void tags', () => {
    const html = `${'<p>row<br>'.repeat(250)}<p>final`

    const text = htmlToPlainText(html)

    expect(text).toContain('row')
    expect(text).toContain('final')
  })

  it('still triggers linear fallback when a stray quote precedes deeply nested tags', () => {
    const html = `<b ">${'<b>'.repeat(170_000)}recovered`
    const startMs = performance.now()

    const text = htmlToPlainText(html)
    const elapsedMs = performance.now() - startMs

    expect(text).toBe('recovered')
    expect(elapsedMs).toBeLessThan(500)
  })

  it('triggers linear fallback for slash-terminated non-void tags that still nest in HTML mode', () => {
    const html = `<p>lead</p>${'<b/>'.repeat(130_000)}trailing visible`
    const startMs = performance.now()

    const text = htmlToPlainText(html)
    const elapsedMs = performance.now() - startMs

    expect(text).toContain('lead')
    expect(text).toContain('trailing visible')
    expect(elapsedMs).toBeLessThan(500)
  })

  it('triggers linear fallback when punctuation-suffixed closing tags do not close open tags in HTML mode', () => {
    const html = `<p>lead</p>${'<b></b!>'.repeat(65_000)}trailing visible`
    const startMs = performance.now()

    const text = htmlToPlainText(html)
    const elapsedMs = performance.now() - startMs

    expect(text).toContain('lead')
    expect(text).toContain('trailing visible')
    expect(elapsedMs).toBeLessThan(500)
  })

  it('triggers linear fallback after short comments, slash-terminated script tags, and double-equals attributes', () => {
    const payloads = [
      `<!-->${'<b>'.repeat(130_000)}after short comment-->`,
      `<!--->${'<b>'.repeat(130_000)}after three-dash comment-->`,
      `<script/>${'<b>'.repeat(130_000)}after self-closing script`,
      `<a x==">${'<b>'.repeat(130_000)}after unquoted attr"`,
      `${'<svg/>'.repeat(85_000)}after repeated self-closing svg`,
      `<svg></math>${'<b/>'.repeat(130_000)}after exited foreign context`,
    ]

    for (const html of payloads) {
      const startMs = performance.now()
      const text = htmlToPlainText(html)
      const elapsedMs = performance.now() - startMs

      expect(text).toContain('after ')
      expect(elapsedMs).toBeLessThan(500)
    }
  })

  it('triggers linear fallback for htmlparser2 declaration and special-tag edge cases', () => {
    const payloads = [
      `<!><script>${'<b>'.repeat(130_000)}after empty declaration`,
      `<!-><script>${'<b>'.repeat(130_000)}after dash declaration`,
      `<tmp><script></xmp>${'<b>'.repeat(130_000)}after tmp special tag`,
      `<xitle><script></title>${'<b>'.repeat(130_000)}after xitle special tag`,
      `<xextarea><script></textarea>${'<b>'.repeat(130_000)}after xextarea special tag`,
      `<script><\x0fscript>${'<b>'.repeat(130_000)}after control-slash script close`,
      `<script>\x1c\x0fscript>${'<b>'.repeat(130_000)}after control-lt script close`,
      `<title>head\x1c/title>${'<b>'.repeat(130_000)}after control-lt title close`,
    ]

    for (const html of payloads) {
      const startMs = performance.now()
      const text = htmlToPlainText(html)
      const elapsedMs = performance.now() - startMs

      expect(text).toContain('after ')
      expect(elapsedMs).toBeLessThan(500)
    }
  })
})
