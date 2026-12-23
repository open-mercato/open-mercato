/** @jest-environment node */
import { brotliCompressSync, deflateSync } from 'node:zlib'
import { PDFDocument, StandardFonts } from 'pdf-lib'
import {
  DEFAULT_PDF_MAX_COMPRESSION_RATIO,
  DEFAULT_PDF_MAX_FILTER_CHAIN_DEPTH,
  DEFAULT_PDF_MAX_STREAMS,
  PdfExpansionBudgetExceededError,
  checkPdfExpansionBudget,
  fitsPdfExpansionBudget,
} from '../pdfExpansionBudget'

const TEN_MB = 10 * 1024 * 1024

function buildSingleStreamPdf(
  streamBytes: Buffer,
  options: {
    filter?: string | null
    lengthOverride?: number | string | null
    extraDictEntries?: string
    extraObjects?: string[]
    trailerExtra?: string
  } = {},
): Buffer {
  const filterEntry = options.filter === null ? '' : `/Filter ${options.filter ?? '/FlateDecode'}`
  const lengthEntry =
    options.lengthOverride === null
      ? ''
      : `/Length ${options.lengthOverride ?? streamBytes.length}`
  const extraDict = options.extraDictEntries ? ` ${options.extraDictEntries}` : ''

  const parts: Buffer[] = [Buffer.from('%PDF-1.4\n', 'latin1')]
  const offsets: number[] = []
  let cursor = parts[0].length

  const pushObj = (objNum: number, body: Buffer) => {
    offsets[objNum] = cursor
    const header = Buffer.from(`${objNum} 0 obj\n`, 'latin1')
    const footer = Buffer.from('\nendobj\n', 'latin1')
    parts.push(header, body, footer)
    cursor += header.length + body.length + footer.length
  }

  pushObj(1, Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1'))
  pushObj(2, Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'latin1'))
  pushObj(
    3,
    Buffer.from(
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> >> >> >>',
      'latin1',
    ),
  )

  const streamBody = Buffer.concat([
    Buffer.from(`<< ${lengthEntry} ${filterEntry}${extraDict} >>\nstream\n`, 'latin1'),
    streamBytes,
    Buffer.from('\nendstream', 'latin1'),
  ])
  pushObj(4, streamBody)

  let nextObjNum = 5
  for (const extra of options.extraObjects ?? []) {
    pushObj(nextObjNum, Buffer.from(extra, 'latin1'))
    nextObjNum += 1
  }

  const xrefOffset = cursor
  let xref = `xref\n0 ${nextObjNum}\n0000000000 65535 f \n`
  for (let i = 1; i < nextObjNum; i += 1) {
    xref += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`
  }
  const trailerExtra = options.trailerExtra ? ` ${options.trailerExtra}` : ''
  const trailer = `trailer\n<< /Size ${nextObjNum} /Root 1 0 R${trailerExtra} >>\nstartxref\n${xrefOffset}\n%%EOF\n`
  parts.push(Buffer.from(xref + trailer, 'latin1'))

  return Buffer.concat(parts)
}

function encodeAscii85(input: Buffer): Buffer {
  const out: number[] = []
  for (let i = 0; i < input.length; i += 4) {
    const remaining = Math.min(4, input.length - i)
    let value = 0
    for (let k = 0; k < 4; k += 1) {
      value = value * 256 + (k < remaining ? input[i + k] : 0)
    }
    if (remaining === 4 && value === 0) {
      out.push(0x7a) // 'z'
      continue
    }
    const digits = [0, 0, 0, 0, 0]
    for (let k = 4; k >= 0; k -= 1) {
      digits[k] = (value % 85) + 33
      value = Math.floor(value / 85)
    }
    for (let k = 0; k < remaining + 1; k += 1) out.push(digits[k])
  }
  out.push(0x7e, 0x3e) // '~>'
  return Buffer.from(out)
}

function encodeRunLengthRepeats(byte: number, totalBytes: number): Buffer {
  const chunks: number[] = []
  let remaining = totalBytes
  while (remaining > 0) {
    const run = Math.min(128, remaining)
    chunks.push(257 - run, byte)
    remaining -= run
  }
  chunks.push(128) // EOD
  return Buffer.from(chunks)
}

function encodeLzwRepeatedByte(byte: number, repeatCount: number): Buffer {
  // Minimal MSB-first PDF LZW encoder (EarlyChange=1) that encodes repeated bytes densely.
  const bits: number[] = []
  const writeBits = (code: number, width: number) => {
    for (let i = width - 1; i >= 0; i -= 1) bits.push((code >> i) & 1)
  }

  let codeSize = 9
  let nextCode = 258
  const dict = new Map<string, number>()
  writeBits(256, codeSize) // CLEAR

  let current = String.fromCharCode(byte)
  for (let i = 1; i < repeatCount; i += 1) {
    const candidate = current + String.fromCharCode(byte)
    if (dict.has(candidate)) {
      current = candidate
    } else {
      const code = current.length === 1 ? current.charCodeAt(0) : dict.get(current)!
      writeBits(code, codeSize)
      if (nextCode < 4096) {
        dict.set(candidate, nextCode)
        nextCode += 1
        if (nextCode + 1 === 512) codeSize = 10
        else if (nextCode + 1 === 1024) codeSize = 11
        else if (nextCode + 1 === 2048) codeSize = 12
      } else {
        writeBits(256, codeSize)
        dict.clear()
        nextCode = 258
        codeSize = 9
      }
      current = String.fromCharCode(byte)
    }
  }
  const finalCode = current.length === 1 ? current.charCodeAt(0) : dict.get(current)!
  writeBits(finalCode, codeSize)
  writeBits(257, codeSize) // EOD

  const out = Buffer.alloc(Math.ceil(bits.length / 8))
  for (let i = 0; i < bits.length; i += 1) {
    if (bits[i]) out[i >> 3] |= 1 << (7 - (i & 7))
  }
  return out
}

async function buildNormalPdfLibDocument(text = 'Quarterly compliance statement'): Promise<Buffer> {
  const doc = await PDFDocument.create()
  const font = await doc.embedFont(StandardFonts.Helvetica)
  const page = doc.addPage([612, 792])
  page.drawText(text, { x: 72, y: 700, size: 14, font })
  return Buffer.from(await doc.save())
}

describe('pdfExpansionBudget', () => {
  it('accepts a normal pdf-lib PDF with FlateDecode streams', async () => {
    const pdf = await buildNormalPdfLibDocument('Normal invoice PDF #13910')
    const result = await checkPdfExpansionBudget(pdf, TEN_MB)
    expect(result.ok).toBe(true)
    expect(result.streamCount).toBeGreaterThanOrEqual(1)
    expect(result.expandedBytes).toBeLessThan(TEN_MB)
    await expect(fitsPdfExpansionBudget(pdf, TEN_MB)).resolves.toBe(true)
  })

  it('rejects a 16 KB -> 16 MB FlateDecode PDF bomb quickly without inflating the whole payload', async () => {
    const rawContent = Buffer.concat([
      Buffer.from('BT /F1 12 Tf 72 700 Td (hello) Tj ET\n', 'latin1'),
      Buffer.alloc(16 * 1024 * 1024, 0x20),
    ])
    const compressed = deflateSync(rawContent, { level: 9 })
    expect(compressed.length).toBeLessThan(32 * 1024)

    const bombPdf = buildSingleStreamPdf(compressed)
    const startedAt = Date.now()
    const result = await checkPdfExpansionBudget(bombPdf, TEN_MB)
    const elapsedMs = Date.now() - startedAt

    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(['compression_ratio_exceeded', 'expanded_size_exceeded']).toContain(result.reason)
    }
    expect(elapsedMs).toBeLessThan(2_000)
  })

  it('rejects a high-compression-ratio PDF bomb even when inflated size is under maxBytes', async () => {
    // 512 KB of spaces compresses to ~600 bytes (> 800:1), well below 10 MB total cap
    const compressed = deflateSync(Buffer.alloc(512 * 1024, 0x20), { level: 9 })
    const pdf = buildSingleStreamPdf(compressed)

    const result = await checkPdfExpansionBudget(pdf, TEN_MB)
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.reason).toBe('compression_ratio_exceeded')
    }
    // Relaxing the ratio cap allows it because expanded size (512 KB) < 10 MB
    await expect(
      fitsPdfExpansionBudget(pdf, TEN_MB, { maxCompressionRatio: 2_000 }),
    ).resolves.toBe(true)
  })

  it('rejects a bomb split across multiple small streams via aggregate ratio cap', async () => {
    // Each stream expands to 128 KB (below 256 KB per-stream floor) from ~160 bytes (~800:1).
    // Four streams together expand to 512 KB from ~640 bytes (> 256 KB floor & > 100:1 aggregate ratio).
    const chunkCompressed = deflateSync(Buffer.alloc(128 * 1024, 0x20), { level: 9 })
    const streams = Array.from({ length: 4 }, (_, index) =>
      Buffer.concat([
        Buffer.from(`${index + 5} 0 obj\n<< /Length ${chunkCompressed.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'),
        chunkCompressed,
        Buffer.from('\nendstream\nendobj\n', 'latin1'),
      ]),
    )
    const pdf = Buffer.concat([Buffer.from('%PDF-1.4\n', 'latin1'), ...streams, Buffer.from('%%EOF\n', 'latin1')])

    const result = await checkPdfExpansionBudget(pdf, TEN_MB)
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.reason).toBe('compression_ratio_exceeded')
    }
  })

  it('rejects a chained double-FlateDecode bomb ([/FlateDecode /FlateDecode])', async () => {
    const inner = deflateSync(Buffer.alloc(2 * 1024 * 1024, 0x41), { level: 9 })
    const outer = deflateSync(inner, { level: 9 })
    const pdf = buildSingleStreamPdf(outer, { filter: '[/FlateDecode /FlateDecode]' })

    const result = await checkPdfExpansionBudget(pdf, TEN_MB)
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(['compression_ratio_exceeded', 'expanded_size_exceeded']).toContain(result.reason)
    }
  })

  it('rejects an ASCII85 + FlateDecode chained bomb and an ASCIIHex + FlateDecode chained bomb', async () => {
    const deflated = deflateSync(Buffer.alloc(2 * 1024 * 1024, 0x20), { level: 9 })

    const a85Pdf = buildSingleStreamPdf(encodeAscii85(deflated), {
      filter: '[/ASCII85Decode /FlateDecode]',
    })
    const a85Result = await checkPdfExpansionBudget(a85Pdf, TEN_MB)
    expect(a85Result.ok).toBe(false)

    const hexPdf = buildSingleStreamPdf(Buffer.from(`${deflated.toString('hex')}>`, 'latin1'), {
      filter: '[/ASCIIHexDecode /FlateDecode]',
    })
    const hexResult = await checkPdfExpansionBudget(hexPdf, TEN_MB)
    expect(hexResult.ok).toBe(false)
  })

  it('rejects RunLengthDecode and LZWDecode bombs', async () => {
    const rlBomb = encodeRunLengthRepeats(0x20, 512 * 1024)
    const rlPdf = buildSingleStreamPdf(rlBomb, { filter: '/RunLengthDecode' })
    const rlResult = await checkPdfExpansionBudget(rlPdf, 256 * 1024)
    expect(rlResult.ok).toBe(false)

    const lzwBomb = encodeLzwRepeatedByte(0x20, 512 * 1024)
    const lzwPdf = buildSingleStreamPdf(lzwBomb, { filter: '/LZWDecode' })
    const lzwResult = await checkPdfExpansionBudget(lzwPdf, TEN_MB)
    expect(lzwResult.ok).toBe(false)
  })

  it('decodes PDF hex-escaped filter names (/Flate#44ecode) and strips comments in stream dicts', async () => {
    const compressed = deflateSync(Buffer.alloc(512 * 1024, 0x20), { level: 9 })
    const pdf = buildSingleStreamPdf(compressed, {
      filter: '% obfuscated filter\n/Flate#44ecode',
    })
    const result = await checkPdfExpansionBudget(pdf, TEN_MB)
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.reason).toBe('compression_ratio_exceeded')
    }
  })

  it('resolves indirect /Filter and /Length references and refuses unresolved /Filter references', async () => {
    const compressed = deflateSync(Buffer.alloc(512 * 1024, 0x20), { level: 9 })
    const indirectBomb = buildSingleStreamPdf(compressed, {
      filter: '5 0 R',
      lengthOverride: '6 0 R',
      extraObjects: ['/FlateDecode', String(compressed.length)],
    })
    const indirectResult = await checkPdfExpansionBudget(indirectBomb, TEN_MB)
    expect(indirectResult.ok).toBe(false)
    if (!indirectResult.ok) {
      expect(indirectResult.reason).toBe('compression_ratio_exceeded')
    }

    const unresolvedFilter = buildSingleStreamPdf(compressed, {
      filter: '99 0 R',
    })
    const unresolvedResult = await checkPdfExpansionBudget(unresolvedFilter, TEN_MB)
    expect(unresolvedResult.ok).toBe(false)
    if (!unresolvedResult.ok) {
      expect(unresolvedResult.reason).toBe('unresolved_filter')
    }
  })

  it('does not trust a lied short /Length to skip inflating the rest of a stream', async () => {
    const compressed = deflateSync(Buffer.alloc(512 * 1024, 0x20), { level: 9 })
    const liedLengthPdf = buildSingleStreamPdf(compressed, {
      lengthOverride: 10,
    })
    const result = await checkPdfExpansionBudget(liedLengthPdf, TEN_MB)
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.reason).toBe('compression_ratio_exceeded')
    }
  })

  it('enforces maxStreams and maxFilterChainDepth caps', async () => {
    const tiny = deflateSync(Buffer.from('BT (a) Tj ET', 'latin1'))
    const manyStreams = Array.from({ length: 6 }, (_, i) =>
      Buffer.concat([
        Buffer.from(`${i + 1} 0 obj\n<< /Length ${tiny.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'),
        tiny,
        Buffer.from('\nendstream\nendobj\n', 'latin1'),
      ]),
    )
    const manyPdf = Buffer.concat([Buffer.from('%PDF-1.4\n', 'latin1'), ...manyStreams, Buffer.from('%%EOF\n', 'latin1')])

    const streamCapResult = await checkPdfExpansionBudget(manyPdf, TEN_MB, { maxStreams: 5 })
    expect(streamCapResult.ok).toBe(false)
    if (!streamCapResult.ok) expect(streamCapResult.reason).toBe('too_many_streams')

    const deepChainPdf = buildSingleStreamPdf(tiny, {
      filter: '[/FlateDecode /FlateDecode /FlateDecode /FlateDecode /FlateDecode]',
    })
    const chainResult = await checkPdfExpansionBudget(deepChainPdf, TEN_MB)
    expect(chainResult.ok).toBe(false)
    if (!chainResult.ok) expect(chainResult.reason).toBe('filter_chain_too_deep')

    expect(DEFAULT_PDF_MAX_STREAMS).toBe(4_096)
    expect(DEFAULT_PDF_MAX_FILTER_CHAIN_DEPTH).toBe(4)
    expect(DEFAULT_PDF_MAX_COMPRESSION_RATIO).toBe(100)
  })

  it('classifies encrypted PDFs whose FlateDecode streams cannot be pre-inflated as encrypted_pdf', async () => {
    const ciphertext = Buffer.from('not-valid-zlib-ciphertext-bytes-0123456789abcdef', 'latin1')
    const encryptedPdf = buildSingleStreamPdf(ciphertext, {
      extraObjects: ['<< /Filter /Standard /V 2 /R 3 /Length 128 >>'],
      trailerExtra: '/Encrypt 5 0 R',
    })
    const result = await checkPdfExpansionBudget(encryptedPdf, TEN_MB)
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.reason).toBe('encrypted_pdf')
    }
  })

  it('rejects oversized CCITTFaxDecode monochrome bitmap declarations', async () => {
    const tinyFax = Buffer.from([0x00, 0x01, 0x02, 0x03])
    const faxBomb = buildSingleStreamPdf(tinyFax, {
      filter: '/CCITTFaxDecode',
      extraDictEntries: '/Subtype /Image /Width 100000 /Height 100000',
    })
    const result = await checkPdfExpansionBudget(faxBomb, TEN_MB)
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.reason).toBe('expanded_size_exceeded')
    }
  })

  it('fails closed when a stream dictionary cannot be parsed due to excessive nesting depth', async () => {
    const compressed = deflateSync(Buffer.alloc(512 * 1024, 0x20), { level: 9 })
    const deepNested = '<< /A '.repeat(20) + '1' + ' >>'.repeat(20)
    const obfuscatedPdf = buildSingleStreamPdf(compressed, {
      extraDictEntries: `/Pad ${deepNested}`,
    })
    const result = await checkPdfExpansionBudget(obfuscatedPdf, TEN_MB)
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.reason).toBe('unresolved_filter')
    }
  })

  it('handles trailing padding bytes after a valid FlateDecode stream without hanging or rejecting', async () => {
    const validZlib = deflateSync(Buffer.from('BT /F1 12 Tf (hello) Tj ET', 'latin1'))
    const padded = Buffer.concat([validZlib, Buffer.alloc(6 * 1024, 0x20)])
    const pdf = buildSingleStreamPdf(padded)
    const result = await checkPdfExpansionBudget(pdf, TEN_MB)
    expect(result.ok).toBe(true)
  })

  it('blocks wrapper/shadow stream bypass attempting to hide an inner FlateDecode bomb', async () => {
    const compressed = deflateSync(Buffer.alloc(1024 * 1024, 0x20), { level: 9 })
    const wrappedBomb = Buffer.concat([
      Buffer.from('%PDF-1.4\n', 'latin1'),
      // Dummy unfiltered wrapper stream whose body spans the real bomb object
      Buffer.from('99 0 obj\n<< >>\nstream\n', 'latin1'),
      Buffer.from(`4 0 obj\n<< /Length ${compressed.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'),
      compressed,
      Buffer.from('\nendstream\nendobj\n', 'latin1'),
      Buffer.from('endstream\nendobj\n%%EOF\n', 'latin1'),
    ])
    const result = await checkPdfExpansionBudget(wrappedBomb, TEN_MB)
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(['compression_ratio_exceeded', 'expanded_size_exceeded']).toContain(result.reason)
    }
  })

  it('enforces abbreviated /F filter key before /Filter (matching pdfjs-dist)', async () => {
    const compressed = deflateSync(Buffer.alloc(512 * 1024, 0x20), { level: 9 })
    const shortFilterPdf = buildSingleStreamPdf(compressed, {
      filter: null,
      extraDictEntries: '/F /FlateDecode',
    })
    const result = await checkPdfExpansionBudget(shortFilterPdf, TEN_MB)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toBe('compression_ratio_exceeded')
  })

  it('fails closed when a trailing duplicate object attempts to shadow an indirect /Filter', async () => {
    const compressed = deflateSync(Buffer.alloc(512 * 1024, 0x20), { level: 9 })
    const shadowedPdf = buildSingleStreamPdf(compressed, {
      filter: '5 0 R',
      extraObjects: ['/FlateDecode'],
      trailerExtra: '',
    })
    // Append a conflicting duplicate `5 0 obj null endobj` after the trailer
    const poisoned = Buffer.concat([shadowedPdf, Buffer.from('\n5 0 obj\nnull\nendobj\n', 'latin1')])
    const result = await checkPdfExpansionBudget(poisoned, TEN_MB)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toBe('unresolved_filter')
  })

  it('handles stream keyword followed by comment or NUL byte before EOL (matching pdfjs-dist)', async () => {
    const compressed = deflateSync(Buffer.alloc(512 * 1024, 0x20), { level: 9 })
    const streamWithComment = Buffer.concat([
      Buffer.from(`%PDF-1.4\n1 0 obj\n<< /Length ${compressed.length} /Filter /FlateDecode >>\nstream%comment\n`, 'latin1'),
      compressed,
      Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1'),
    ])
    const result = await checkPdfExpansionBudget(streamWithComment, TEN_MB)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toBe('compression_ratio_exceeded')
  })

  it('handles >4096-byte comments between >> and stream without skipping the stream', async () => {
    const compressed = deflateSync(Buffer.alloc(512 * 1024, 0x20), { level: 9 })
    const longComment = `%${'x'.repeat(8192)}\n`
    const commentedPdf = Buffer.concat([
      Buffer.from(`%PDF-1.4\n1 0 obj\n<< /Length ${compressed.length} /Filter /FlateDecode >>\n${longComment}stream\n`, 'latin1'),
      compressed,
      Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1'),
    ])
    const result = await checkPdfExpansionBudget(commentedPdf, TEN_MB)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toBe('compression_ratio_exceeded')
  })

  it('does not allow CCITTFaxDecode /Rows 0 to bypass /Height pixel estimation', async () => {
    const tinyFax = Buffer.from([0x00, 0x01, 0x02, 0x03])
    const faxRowsZeroBomb = buildSingleStreamPdf(tinyFax, {
      filter: '/CCITTFaxDecode',
      extraDictEntries: '/Subtype /Image /Width 100000 /Height 100000 /DecodeParms << /Columns 100000 /Rows 0 >>',
    })
    const result = await checkPdfExpansionBudget(faxRowsZeroBomb, TEN_MB)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toBe('expanded_size_exceeded')
  })

  it('blocks PredictorStream allocation bombs with huge /Columns in /DecodeParms', async () => {
    const tinyFlate = deflateSync(Buffer.from([0x00, 0x01]))
    const predictorBomb = buildSingleStreamPdf(tinyFlate, {
      filter: '/FlateDecode',
      extraDictEntries: '/DecodeParms << /Predictor 12 /Columns 50000000 /Colors 4 /BitsPerComponent 8 >>',
    })
    const result = await checkPdfExpansionBudget(predictorBomb, TEN_MB)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toBe('expanded_size_exceeded')
  })

  it('blocks DCTDecode JPEG pixel bombs via SOF header and dictionary dimensions', async () => {
    // Minimal JPEG with SOI + SOF0 declaring 20000x20000 (400 MP)
    const hugeJpeg = Buffer.from([
      0xff, 0xd8, // SOI
      0xff, 0xc0, // SOF0
      0x00, 0x0b, // segment length 11
      0x08, // 8-bit precision
      0x4e, 0x20, // height = 20000
      0x4e, 0x20, // width = 20000
      0x01, 0x01, 0x11, 0x00,
      0xff, 0xd9, // EOI
    ])
    const jpegBomb = buildSingleStreamPdf(hugeJpeg, {
      filter: '/DCTDecode',
      extraDictEntries: '/Subtype /Image /Width 10 /Height 10',
    })
    const result = await checkPdfExpansionBudget(jpegBomb, TEN_MB)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toBe('expanded_size_exceeded')
  })

  it('blocks FlateDecode bombs hidden inside inline images (BI ... ID ... EI)', async () => {
    const compressed = deflateSync(Buffer.alloc(512 * 1024, 0x20), { level: 9 })
    const contentStream = Buffer.concat([
      Buffer.from('q BI /W 100 /H 100 /CS /G /BPC 8 /F /Fl ID ', 'latin1'),
      compressed,
      Buffer.from(' EI Q', 'latin1'),
    ])
    const inlineBombPdf = buildSingleStreamPdf(contentStream, { filter: null })
    const result = await checkPdfExpansionBudget(inlineBombPdf, TEN_MB)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toBe('compression_ratio_exceeded')
  })

  it('bounds BrotliDecode streams supported by pdfjs-dist v6', async () => {
    const brotliBomb = brotliCompressSync(Buffer.alloc(512 * 1024, 0x20))
    const brotliPdf = buildSingleStreamPdf(brotliBomb, { filter: '/BrotliDecode' })
    const result = await checkPdfExpansionBudget(brotliPdf, TEN_MB)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toBe('compression_ratio_exceeded')
  })

  it('avoids quadratic CPU stalls on repeated obj tokens before a stream dictionary', async () => {
    const repeatedObjs = ' obj '.repeat(50_000)
    const malicious = Buffer.from(`%PDF-1.4\n${repeatedObjs}>>\nstream\nhello\nendstream\n%%EOF\n`, 'latin1')
    const startedAt = Date.now()
    const result = await checkPdfExpansionBudget(malicious, TEN_MB)
    expect(Date.now() - startedAt).toBeLessThan(1_000)
    expect(result.ok).toBe(false)
  })

  it('aborts promptly when AbortSignal is triggered', async () => {
    const controller = new AbortController()
    controller.abort()
    const pdf = await buildNormalPdfLibDocument('abort check')
    const result = await checkPdfExpansionBudget(pdf, TEN_MB, { signal: controller.signal })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toBe('aborted')
  })

  it('does not falsely throttle shrinking ASCIIHexDecode streams after a near-floor Flate stream', async () => {
    // First stream expands to 250 KB (under 256 KB floor) from ~300 bytes
    const flateNearFloor = deflateSync(Buffer.alloc(250 * 1024, 0x20), { level: 9 })
    // Second stream is ASCIIHexDecode (200 bytes -> 100 bytes, shrinking)
    const hexPayload = Buffer.from(`${'41'.repeat(100)}>`, 'latin1')
    const pdf = Buffer.concat([
      Buffer.from('%PDF-1.4\n', 'latin1'),
      Buffer.from(`1 0 obj\n<< /Length ${flateNearFloor.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'),
      flateNearFloor,
      Buffer.from('\nendstream\nendobj\n', 'latin1'),
      Buffer.from(`2 0 obj\n<< /Length ${hexPayload.length} /Filter /ASCIIHexDecode >>\nstream\n`, 'latin1'),
      hexPayload,
      Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1'),
    ])
    const result = await checkPdfExpansionBudget(pdf, TEN_MB)
    expect(result.ok).toBe(true)
  })

  it('exposes typed PdfExpansionBudgetExceededError metadata', () => {
    const error = new PdfExpansionBudgetExceededError('compression_ratio_exceeded', TEN_MB, 16 * 1024 * 1024)
    expect(error).toBeInstanceOf(Error)
    expect(error.code).toBe('pdf_expansion_budget_exceeded')
    expect(error.reason).toBe('compression_ratio_exceeded')
    expect(error.maxBytes).toBe(TEN_MB)
  })
})
