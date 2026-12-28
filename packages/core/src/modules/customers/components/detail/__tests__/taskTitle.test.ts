import { resolveTaskTitle } from '../taskTitle'

describe('generated task title Unicode boundaries', () => {
  it('omits a supplementary character that would exceed the title limit', () => {
    const title = resolveTaskTitle(null, `${'a'.repeat(199)}😀`)

    expect(title).toBe('a'.repeat(199))
    expect(Buffer.from(title, 'utf8').toString('utf8')).toBe(title)
  })

  it('keeps a complete supplementary character that fits the limit', () => {
    const description = `${'a'.repeat(198)}😀more`

    expect(resolveTaskTitle(null, description)).toBe(`${'a'.repeat(198)}😀`)
  })

  it('preserves an existing explicit title', () => {
    expect(resolveTaskTitle(' Existing 😀 title ', 'Other description')).toBe(' Existing 😀 title ')
  })
})
