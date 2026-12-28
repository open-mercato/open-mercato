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

  it('handles 10,000 nested <div> elements without throwing RangeError', () => {
    const html = `${'<div>'.repeat(10_000)}Deep text${'</div>'.repeat(10_000)}`
    const start = performance.now()
    const text = htmlToPlainText(html)
    const elapsedMs = performance.now() - start

    expect(text).toBe('Deep text')
    expect(elapsedMs).toBeLessThan(500)
  })

  it('prevents event-loop stall and amplification on 400 nested blockquotes with large multi-line text', () => {
    const body = 'line\n'.repeat(400_000) // ~2 MB
    const html = `${'<blockquote>'.repeat(400)}${body}${'</blockquote>'.repeat(400)}`
    const start = performance.now()
    const text = htmlToPlainText(html)
    const elapsedMs = performance.now() - start

    expect(text).toContain('line')
    expect(text.length).toBeLessThanOrEqual(body.length)
    expect(elapsedMs).toBeLessThan(500)
  })

  it('prevents event-loop stall on nested lists and amplification-budget blockquotes below maxIndentDepth', () => {
    const body = 'a\n'.repeat(128 * 1024) // 256 KB
    const nestedLists = `${'<ul><li>'.repeat(100)}item\n${body}${'</li></ul>'.repeat(100)}`
    const mediumQuotes = `${'<blockquote>'.repeat(12)}${body}${'</blockquote>'.repeat(12)}`

    const listStart = performance.now()
    const listText = htmlToPlainText(nestedLists)
    expect(performance.now() - listStart).toBeLessThan(500)
    expect(listText).toContain('item')

    const quoteStart = performance.now()
    const quoteText = htmlToPlainText(mediumQuotes)
    expect(performance.now() - quoteStart).toBeLessThan(500)
    expect(quoteText).toContain('a')
  })

  it('supports optional maxInputChars without changing default behavior', () => {
    const html = `<p>Visible start</p>${'<p>padding</p>'.repeat(100)}<p>TAIL-MARKER</p>`
    const truncated = htmlToPlainText(html, { maxInputChars: 120 })
    const full = htmlToPlainText(html)

    expect(truncated).toContain('Visible start')
    expect(truncated).not.toContain('TAIL-MARKER')
    expect(full).toContain('TAIL-MARKER')
  })

  it('omits script/style/comments and avoids double-decoding entities in the linear fallback', () => {
    const deepPrefix = '<div>'.repeat(200)
    const deepSuffix = '</div>'.repeat(200)
    const html = [
      deepPrefix,
      '<!-- secret comment -->',
      '<style>.hidden { display: none; }</style>',
      '<script>alert("xss")</script>',
      '<p>Hello &amp;amp; &lt;world&gt; &#x27;ok&#39;</p>',
      '<p>Second line<br>Third line</p>',
      deepSuffix,
    ].join('')

    const text = htmlToPlainText(html)

    expect(text).toContain("Hello &amp; <world> 'ok'")
    expect(text).toContain('Second line\nThird line')
    expect(text).not.toContain('secret comment')
    expect(text).not.toContain('display: none')
    expect(text).not.toContain('alert')
  })

  it('does not falsely trigger fallback on flat unclosed <p> siblings or stall on stray quotes', () => {
    const flatParagraphs = '<p>item '.repeat(300)
    expect(htmlToPlainText(flatParagraphs)).toContain('item')

    const strayQuote = `<div title="${'a'.repeat(50_000)}<p>ok</p>`
    const start = performance.now()
    htmlToPlainText(strayQuote)
    expect(performance.now() - start).toBeLessThan(500)
  })

  it('cannot be bypassed by stray quotes outside attribute values or HTML5 abrupt comments', () => {
    const body = 'a\n'.repeat(128 * 1024)
    const attacks = [
      `<div ">${'<div>'.repeat(10_000)}secret${'</div>'.repeat(10_000)}`,
      `<span x'>${'<blockquote>'.repeat(400)}secret\n${body}${'</blockquote>'.repeat(400)}`,
      `<!-->${'<blockquote>'.repeat(400)}secret\n${body}${'</blockquote>'.repeat(400)}`,
      `<!--->${'<blockquote>'.repeat(400)}secret\n${body}${'</blockquote>'.repeat(400)}`,
      `<!-- x --!>${'<blockquote>'.repeat(400)}secret\n${body}${'</blockquote>'.repeat(400)}`,
    ]
    for (const attack of attacks) {
      const start = performance.now()
      const output = htmlToPlainText(attack)
      const elapsedMs = performance.now() - start
      expect(elapsedMs).toBeLessThan(500)
      expect(output).toContain('secret')
      expect(output.length).toBeLessThanOrEqual(attack.length)
    }
  })

  it('cannot be bypassed by self-closing raw-text tags or non-delimiter tag-name characters', () => {
    const body = 'a\n'.repeat(64 * 1024)
    const nestedQuotes = `${'<blockquote>'.repeat(400)}secret\n${body}${'</blockquote>'.repeat(400)}`
    const attacks = [
      `<textarea/>${nestedQuotes}`,
      `<title/>${nestedQuotes}`,
      `<xmp/>${nestedQuotes}`,
      `<svg><script/>${nestedQuotes}`,
      `<textarea a="1"/>${nestedQuotes}`,
      `<script!>${nestedQuotes}`,
      `<style!>${nestedQuotes}`,
      `<textarea!>${nestedQuotes}`,
      `<title.x>${nestedQuotes}`,
      `<textarea=1>${nestedQuotes}`,
      `${'<blockquote></blockquote/x>'.repeat(400)}secret\n${body}`,
      `${'<blockquote></blockquote!>'.repeat(400)}secret\n${body}`,
    ]
    for (const attack of attacks) {
      const start = performance.now()
      const output = htmlToPlainText(attack)
      const elapsedMs = performance.now() - start
      expect(elapsedMs).toBeLessThan(500)
      expect(output).toContain('secret')
      expect(output.length).toBeLessThanOrEqual(attack.length)
    }
  })
})
