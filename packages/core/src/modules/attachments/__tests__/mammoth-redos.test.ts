import { performance } from 'node:perf_hooks'

type Token = {
  name: string
  value: string | null
}

type StyleMapTokeniser = {
  tokenise: (input: string) => Token[]
}

describe('mammoth style-map tokenizer ReDoS regression (CVE-2026-105219)', () => {
  it.each([
    { label: 'repeated escape sequences', payload: '\\a'.repeat(50) },
    { label: 'trailing unterminated escape', payload: `${'\\a'.repeat(50)}\\` },
  ])('tokenizes an unterminated quoted string with $label in linear time', ({ payload }) => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const tokeniser = require('mammoth/lib/styles/parser/tokeniser') as StyleMapTokeniser
    const start = performance.now()
    const tokens = tokeniser.tokenise(`'${payload}`)
    const elapsedMs = performance.now() - start

    expect(tokens.map(({ name, value }) => ({ name, value }))).toEqual([
      { name: 'unterminated-string', value: payload },
      { name: 'end', value: null },
    ])
    expect(elapsedMs).toBeLessThan(1000)
  })
})
