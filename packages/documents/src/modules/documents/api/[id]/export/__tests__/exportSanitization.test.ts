jest.mock('puppeteer-core', () => ({
  __esModule: true,
  default: { launch: jest.fn() },
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({ resolve: () => ({}) }),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(),
}))

import { deflateSync } from 'node:zlib'

import {
  sanitizeDocxExportContent,
  sanitizePdfExportContent,
} from '../route'

function crc32(bytes: Buffer): number {
  let crc = 0xffffffff
  for (const byte of bytes) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0)
    }
  }
  return (crc ^ 0xffffffff) >>> 0
}

function pngChunk(type: string, data: Buffer): Buffer {
  const typeBytes = Buffer.from(type, 'ascii')
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length)
  const checksum = Buffer.alloc(4)
  checksum.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])))
  return Buffer.concat([length, typeBytes, data, checksum])
}

function makePng(width = 1, height = 1): Buffer {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(Buffer.from([0, 0, 0, 0, 0]))),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

describe('document export linear-time HTML sanitization (#14652)', () => {
  const embeddedPng = `data:image/png;base64,${makePng().toString('base64')}`

  it('handles 40,000 unclosed <img tags in DOCX export in linear time', () => {
    const startedAt = performance.now()
    const html = sanitizeDocxExportContent('<img '.repeat(40_000))
    const elapsedMs = performance.now() - startedAt

    expect(html).toBe('')
    expect(elapsedMs).toBeLessThan(1_000)
  })

  it('preserves a valid embedded image before unclosed <img tags in linear time', () => {
    const input = `<p>Keep</p><img src="${embeddedPng}" alt="logo" width="1">${'<img '.repeat(40_000)}`
    const startedAt = performance.now()
    const html = sanitizeDocxExportContent(input)
    const elapsedMs = performance.now() - startedAt

    expect(elapsedMs).toBeLessThan(1_000)
    expect(html).toContain('<p>Keep</p>')
    expect(html).toContain(`<img src="${embeddedPng}" alt="logo" width="1" />`)
    expect(html).not.toContain('docx.invalid')
  })

  it('preserves a valid embedded image whose attributes contain "<"', () => {
    const input = `<p>Comparison</p><img alt="a < b" src="${embeddedPng}" width="1">`
    const html = sanitizeDocxExportContent(input)

    expect(html).toContain('<p>Comparison</p>')
    expect(html).toContain(`src="${embeddedPng}"`)
    expect(html).toContain('alt="a &lt; b"')
  })

  it('handles unclosed <img fragments preceding a closed image tag in linear time', () => {
    const input = `${'<img '.repeat(40_000)}<img src="${embeddedPng}" alt="tail">`
    const startedAt = performance.now()
    const html = sanitizeDocxExportContent(input)
    const elapsedMs = performance.now() - startedAt

    expect(elapsedMs).toBeLessThan(1_000)
    expect(html).not.toContain('docx.invalid')
  })

  it('drops duplicate src attributes cleanly without excessive scanning', () => {
    const duplicateInput = `<p>Safe</p><img src="${embeddedPng}" src="https://attacker.example/x.png">`
    expect(sanitizeDocxExportContent(duplicateInput)).toBe('<p>Safe</p>')

    const manySources = `<p>Safe</p><img ${'src="a" '.repeat(10_000)}>`
    const startedAt = performance.now()
    const html = sanitizeDocxExportContent(manySources)
    const elapsedMs = performance.now() - startedAt

    expect(html).toBe('<p>Safe</p>')
    expect(elapsedMs).toBeLessThan(1_000)
  })

  it('handles unclosed <img and <mark tags in PDF export in linear time', () => {
    const imgStart = performance.now()
    expect(sanitizePdfExportContent('<img '.repeat(40_000))).toBe('')
    expect(performance.now() - imgStart).toBeLessThan(1_000)

    const markStart = performance.now()
    expect(sanitizePdfExportContent('<mark '.repeat(40_000))).toBe('')
    expect(performance.now() - markStart).toBeLessThan(1_000)

    const markWithLt = sanitizePdfExportContent('<p><mark data-note="a < b">Hi</mark></p>')
    expect(markWithLt).toContain('<span style="background-color:#fef08a">Hi</span>')
  })

  it('handles adversarial <span inputs in PDF entity-ref conversion in linear time', () => {
    for (const payload of [
      '<span '.repeat(40_000),
      `${'<span '.repeat(40_000)}></span>`,
      '<span data-entity-ref>'.repeat(40_000),
    ]) {
      const startedAt = performance.now()
      const html = sanitizePdfExportContent(payload)
      const elapsedMs = performance.now() - startedAt

      expect(elapsedMs).toBeLessThan(1_000)
      expect(html).not.toContain('<strong><code>')
    }
  })

  it('preserves entity-ref span semantics including Unicode text and non-matching attributes', () => {
    const html = sanitizePdfExportContent([
      '<p>İstanbul ',
      '<span data-entity-ref="1" data-entity-id="111">Chip</span> ',
      '<span data-entity-ref-extra>NotChip</span> ',
      '<span xdata-entity-ref>AlsoNotChip</span>',
      '</p>',
    ].join(''))

    expect(html).toContain('İstanbul ')
    expect(html).toContain('<strong><code><span>Chip</span></code></strong>')
    expect(html).not.toContain('<strong><code><span>NotChip</span></code></strong>')
    expect(html).not.toContain('<strong><code><span>AlsoNotChip</span></code></strong>')
    expect(html).toContain('NotChip')
    expect(html).toContain('AlsoNotChip')
  })

  it('promotes leading table header rows in linear time on deeply nested and unclosed tables', () => {
    for (const payload of [
      '<table><tbody><tr><th>'.repeat(8_000),
      `${'<table><tbody><tr><th>'.repeat(8_000)}</th><td>Cell</td></tr></tbody></table>`,
      `${'<table><tbody><tr><th>'.repeat(8_000)}${'</th></tr></tbody></table>'.repeat(8_000)}`,
    ]) {
      const startedAt = performance.now()
      sanitizePdfExportContent(payload)
      const elapsedMs = performance.now() - startedAt

      expect(elapsedMs).toBeLessThan(1_500)
    }
  })

  it('promotes a valid table header row that follows a mixed header/data table', () => {
    const html = sanitizePdfExportContent([
      '<table><tbody><tr><th>A</th><td>B</td></tr></tbody></table>',
      '<table><tbody><tr><th>Name</th><th>Value</th></tr><tr><td>X</td><td>1</td></tr></tbody></table>',
    ].join(''))

    expect(html).toContain('<table><tbody><tr><th>A</th><td>B</td></tr></tbody></table>')
    expect(html).toContain('<table><thead><tr><th>Name</th><th>Value</th></tr></thead><tbody><tr><td>X</td><td>1</td></tr></tbody></table>')
  })
})
