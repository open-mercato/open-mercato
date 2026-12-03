import { readFileSync } from 'node:fs'
import path from 'node:path'
import { QUOTE_DOCUMENT_PRINT_LIGHT_TOKENS, QUOTE_DOCUMENT_PRINT_STYLES } from '../quoteDocumentPrintStyles'

const APP_GLOBALS_CSS = path.resolve(__dirname, '../../../../../../../../apps/mercato/src/app/globals.css')

function printBlock(): string {
  const start = QUOTE_DOCUMENT_PRINT_STYLES.indexOf('@media print')
  expect(start).toBeGreaterThanOrEqual(0)
  return QUOTE_DOCUMENT_PRINT_STYLES.slice(start)
}

function documentRule(): string {
  const block = printBlock()
  const match = block.match(/\n {2}\[data-quote-document\] \{([^}]*)\}/)
  expect(match).not.toBeNull()
  return match?.[1] ?? ''
}

function lightRootBlock(css: string): string {
  const match = css.match(/\n:root \{([\s\S]*?)\n\}/)
  expect(match).not.toBeNull()
  return match?.[1] ?? ''
}

describe('QUOTE_DOCUMENT_PRINT_STYLES', () => {
  it('pins the printed document to the light color scheme', () => {
    expect(documentRule()).toContain('color-scheme: light;')
  })

  it('redefines every theme token the document uses to its light value under print', () => {
    const rule = documentRule()
    for (const token of ['--background', '--foreground', '--muted-foreground', '--border']) {
      const value = QUOTE_DOCUMENT_PRINT_LIGHT_TOKENS[token]
      expect(value).toBeDefined()
      expect(rule).toContain(`${token}: ${value};`)
    }
  })

  it('keeps exact color printing scoped to the document only', () => {
    const occurrences = QUOTE_DOCUMENT_PRINT_STYLES.match(/(?<!-webkit-)print-color-adjust: exact/g) ?? []
    expect(occurrences).toHaveLength(1)
    expect(documentRule()).toContain('print-color-adjust: exact;')
  })

  it('matches the light theme values defined in the app globals', () => {
    const rootBlock = lightRootBlock(readFileSync(APP_GLOBALS_CSS, 'utf8'))
    for (const [token, value] of Object.entries(QUOTE_DOCUMENT_PRINT_LIGHT_TOKENS)) {
      const escapedToken = token.replace(/[-]/g, '\\-')
      const declaration = rootBlock.match(new RegExp(`\\n\\s*${escapedToken}:\\s*([^;]+);`))
      expect(declaration?.[1]?.trim()).toBe(value)
    }
  })
})
