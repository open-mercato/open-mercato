import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { LegalMarkdownBody } from '../renderLegalMarkdown'

describe('LegalMarkdownBody', () => {
  it('renders headings, lists, and safe links', () => {
    const html = renderToStaticMarkup(
      React.createElement(LegalMarkdownBody, {
        markdown: [
          '# Privacy Policy',
          '',
          'See [Terms](/terms), [Section](#rights), [Site](https://example.com), and [Email](mailto:privacy@example.com).',
          '',
          '- First item',
          '- **Bold** and `code`',
        ].join('\n'),
      }),
    )

    expect(html).toContain('<h2>Privacy Policy</h2>')
    expect(html).toContain('href="/terms"')
    expect(html).toContain('href="#rights"')
    expect(html).toContain('href="https://example.com" target="_blank" rel="noopener noreferrer"')
    expect(html).toContain('href="mailto:privacy@example.com"')
    expect(html).toContain('<strong>Bold</strong>')
    expect(html).toContain('<code>code</code>')
  })

  it('strips javascript:, data:, and protocol-relative // links', () => {
    const html = renderToStaticMarkup(
      React.createElement(LegalMarkdownBody, {
        markdown: [
          '[XSS](javascript:alert(1))',
          '[Data](data:text/html,<script>alert(1)</script>)',
          '[ProtoRel](//evil.example/phish)',
        ].join(' '),
      }),
    )

    expect(html).not.toContain('<a ')
    expect(html).not.toContain('javascript:')
    expect(html).not.toContain('data:text/html')
    expect(html).not.toContain('//evil.example')
    expect(html).toContain('XSS')
    expect(html).toContain('Data')
    expect(html).toContain('ProtoRel')
  })
})
