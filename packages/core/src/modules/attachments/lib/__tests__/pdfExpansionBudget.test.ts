/** @jest-environment node */
import { brotliCompressSync, deflateSync } from 'node:zlib'
import { PDFDocument, StandardFonts } from 'pdf-lib'
import {
  DEFAULT_PDF_MAX_COMPRESSION_RATIO,
  DEFAULT_PDF_MAX_FILTER_CHAIN_DEPTH,
  DEFAULT_PDF_MAX_FORM_INVOCATIONS,
  DEFAULT_PDF_MAX_STREAMS,
  PdfExpansionBudgetExceededError,
  checkPdfExpansionBudget,
  fitsPdfExpansionBudget,
  resolveDefaultPdfMaxFormInvocations,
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

  it('blocks mid-string obj and >256 KB literal-string parser differentials in stream dictionaries', async () => {
    const compressed = deflateSync(Buffer.alloc(512 * 1024, 0x20), { level: 9 })
    const midStringObj = buildSingleStreamPdf(compressed, {
      extraDictEntries: '/Note ( obj << /A 1 %)\n',
    })
    const midStringResult = await checkPdfExpansionBudget(midStringObj, TEN_MB)
    expect(midStringResult.ok).toBe(false)
    if (!midStringResult.ok) expect(midStringResult.reason).toBe('compression_ratio_exceeded')

    const oversizedPad = buildSingleStreamPdf(compressed, {
      extraDictEntries: `/Pad (${'a'.repeat(270_000)} << /A 1 %)\n`,
    })
    const oversizedResult = await checkPdfExpansionBudget(oversizedPad, TEN_MB)
    expect(oversizedResult.ok).toBe(false)
  })

  it('does not fail open when a >256 KB single-line comment separates >> and stream', async () => {
    const compressed = deflateSync(Buffer.alloc(512 * 1024, 0x20), { level: 9 })
    const hugeComment = `%${'x'.repeat(300_000)}\n`
    const commentedPdf = Buffer.concat([
      Buffer.from(`%PDF-1.4\n1 0 obj\n<< /Length ${compressed.length} /Filter /FlateDecode >>\n${hugeComment}stream\n`, 'latin1'),
      compressed,
      Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1'),
    ])
    const result = await checkPdfExpansionBudget(commentedPdf, TEN_MB)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toBe('compression_ratio_exceeded')
  })

  it('rejects truncated Flate streams with embedded endstream when /Length is unresolved', async () => {
    // Two-block zlib payload: Block 1 (uncompressed stored block, BFINAL=0) contains "hello endstream ";
    // Block 2 (BFINAL=1) would inflate to 512 KB.
    const block1Payload = Buffer.from('hello endstream ', 'latin1')
    const len = block1Payload.length
    const nlen = len ^ 0xffff
    const zlibHeader = Buffer.from([0x78, 0x9c])
    const storedBlockHeader = Buffer.from([0x00, len & 0xff, (len >> 8) & 0xff, nlen & 0xff, (nlen >> 8) & 0xff])
    const block2 = deflateSync(Buffer.alloc(512 * 1024, 0x20), { level: 9 }).subarray(2)
    const crafted = Buffer.concat([zlibHeader, storedBlockHeader, block1Payload, block2])

    const pdf = buildSingleStreamPdf(crafted, {
      lengthOverride: '99 0 R',
    })
    const result = await checkPdfExpansionBudget(pdf, TEN_MB)
    expect(result.ok).toBe(false)
  })

  it('blocks inline image bombs inside compressed content streams, without whitespace after BI, and with embedded EI in JPEG COM', async () => {
    const innerBomb = deflateSync(Buffer.alloc(512 * 1024, 0x20), { level: 9 })
    const contentStream = Buffer.concat([
      Buffer.from('q BI /W 100 /H 100 /CS /G /BPC 8 /F /Fl ID ', 'latin1'),
      innerBomb,
      Buffer.from(' EI Q', 'latin1'),
    ])
    const compressedContent = deflateSync(contentStream, { level: 9 })
    const compressedInlinePdf = buildSingleStreamPdf(compressedContent)
    const compressedRes = await checkPdfExpansionBudget(compressedInlinePdf, TEN_MB)
    expect(compressedRes.ok).toBe(false)

    const noWsInline = Buffer.concat([
      Buffer.from('q BI/W 100 /H 100 /F /Fl ID ', 'latin1'),
      innerBomb,
      Buffer.from(' EI Q', 'latin1'),
    ])
    const noWsPdf = buildSingleStreamPdf(noWsInline, { filter: null })
    const noWsRes = await checkPdfExpansionBudget(noWsPdf, TEN_MB)
    expect(noWsRes.ok).toBe(false)

    // Inline JPEG with COM marker containing " EI " before SOF0 (20000x20000)
    const jpegWithComEi = Buffer.from([
      0xff, 0xd8, // SOI
      0xff, 0xfe, 0x00, 0x06, 0x20, 0x45, 0x49, 0x20, // COM " EI "
      0xff, 0xc0, 0x00, 0x0b, 0x08, 0x4e, 0x20, 0x4e, 0x20, 0x01, 0x01, 0x11, 0x00, // SOF0 20000x20000
      0xff, 0xd9, // EOI
    ])
    const inlineJpegStream = Buffer.concat([
      Buffer.from('q BI /W 10 /H 10 /F /DCT ID ', 'latin1'),
      jpegWithComEi,
      Buffer.from(' EI Q', 'latin1'),
    ])
    const inlineJpegPdf = buildSingleStreamPdf(inlineJpegStream, { filter: null })
    const inlineJpegRes = await checkPdfExpansionBudget(inlineJpegPdf, TEN_MB)
    expect(inlineJpegRes.ok).toBe(false)
    if (!inlineJpegRes.ok) expect(inlineJpegRes.reason).toBe('expanded_size_exceeded')
  })

  it('blocks PredictorStream bombs via /BPC, /DP precedence, shadowed indirect /DecodeParms, and unresolved /DecodeParms', async () => {
    const tinyFlate = deflateSync(Buffer.from([0x00, 0x01]))

    const bpcBomb = buildSingleStreamPdf(tinyFlate, {
      extraDictEntries: '/DecodeParms << /Predictor 12 /Columns 1 /Colors 1 /BPC 1000000000 >>',
    })
    expect((await checkPdfExpansionBudget(bpcBomb, TEN_MB)).ok).toBe(false)

    const dpPrecedenceBomb = buildSingleStreamPdf(tinyFlate, {
      extraDictEntries: '/DecodeParms << >> /DP << /Predictor 12 /Columns 50000000 /Colors 4 /BitsPerComponent 8 >>',
    })
    expect((await checkPdfExpansionBudget(dpPrecedenceBomb, TEN_MB)).ok).toBe(false)

    const shadowedDpPdf = buildSingleStreamPdf(tinyFlate, {
      extraDictEntries: '/DecodeParms 5 0 R',
      extraObjects: ['<< >>'],
    })
    const shadowedWithBomb = Buffer.concat([
      shadowedDpPdf,
      Buffer.from('\n5 0 obj\n<< /Predictor 12 /Columns 50000000 /Colors 4 /BitsPerComponent 8 >>\nendobj\n', 'latin1'),
    ])
    expect((await checkPdfExpansionBudget(shadowedWithBomb, TEN_MB)).ok).toBe(false)

    const unresolvedDp = buildSingleStreamPdf(tinyFlate, {
      extraDictEntries: '/DecodeParms 99 0 R',
    })
    const unresolvedRes = await checkPdfExpansionBudget(unresolvedDp, TEN_MB)
    expect(unresolvedRes.ok).toBe(false)
    if (!unresolvedRes.ok) expect(unresolvedRes.reason).toBe('unresolved_filter')
  })

  it('blocks DCTDecode leading-junk SOI, JPXDecode SIZ dimensions, and cumulative multi-image pixels', async () => {
    // Leading 0x00 before SOI FF D8
    const junkPrefixedJpeg = Buffer.from([
      0x00, 0x00,
      0xff, 0xd8,
      0xff, 0xc0, 0x00, 0x0b, 0x08, 0x4e, 0x20, 0x4e, 0x20, 0x01, 0x01, 0x11, 0x00,
      0xff, 0xd9,
    ])
    const junkJpegPdf = buildSingleStreamPdf(junkPrefixedJpeg, {
      filter: '/DCTDecode',
      extraDictEntries: '/Subtype /Image /Width 10 /Height 10',
    })
    expect((await checkPdfExpansionBudget(junkJpegPdf, TEN_MB)).ok).toBe(false)

    // JPX codestream with SIZ marker FF 51 declaring 40000x40000 while dict claims 1x1
    const jpxSiz = Buffer.alloc(44)
    jpxSiz[0] = 0xff
    jpxSiz[1] = 0x51
    jpxSiz.writeUInt16BE(41, 2) // Lsiz
    jpxSiz.writeUInt32BE(40_000, 6) // Xsiz
    jpxSiz.writeUInt32BE(40_000, 10) // Ysiz
    jpxSiz.writeUInt32BE(0, 14) // XOsiz
    jpxSiz.writeUInt32BE(0, 18) // YOsiz
    const jpxBomb = buildSingleStreamPdf(jpxSiz, {
      filter: '/JPXDecode',
      extraDictEntries: '/Subtype /Image /Width 1 /Height 1',
    })
    expect((await checkPdfExpansionBudget(jpxBomb, TEN_MB)).ok).toBe(false)

    // Three 5000x5000 (25 MP each) JPEGs = 75 MP > 50 MP cumulative cap
    const medJpeg = Buffer.from([
      0xff, 0xd8,
      0xff, 0xc0, 0x00, 0x0b, 0x08, 0x13, 0x88, 0x13, 0x88, 0x01, 0x01, 0x11, 0x00, // 5000x5000
      0xff, 0xd9,
    ])
    const multiImageStreams = Array.from({ length: 3 }, (_, idx) =>
      Buffer.concat([
        Buffer.from(`${idx + 1} 0 obj\n<< /Subtype /Image /Length ${medJpeg.length} /Filter /DCTDecode /Width 5000 /Height 5000 >>\nstream\n`, 'latin1'),
        medJpeg,
        Buffer.from('\nendstream\nendobj\n', 'latin1'),
      ]),
    )
    const multiImagePdf = Buffer.concat([Buffer.from('%PDF-1.4\n', 'latin1'), ...multiImageStreams, Buffer.from('%%EOF\n', 'latin1')])
    const multiImageRes = await checkPdfExpansionBudget(multiImagePdf, TEN_MB)
    expect(multiImageRes.ok).toBe(false)
    if (!multiImageRes.ok) expect(multiImageRes.reason).toBe('expanded_size_exceeded')
  })

  it('rejects a double-compressed FlateDecode bomb hidden inside /Type /ObjStm', async () => {
    const innerBomb = deflateSync(Buffer.alloc(16 * 1024 * 1024, 0x20), { level: 9 })
    const innerStreamObj = Buffer.concat([
      Buffer.from(`<< /Length ${innerBomb.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'),
      innerBomb,
      Buffer.from('\nendstream', 'latin1'),
    ])
    const objStmHeader = Buffer.from('4 0 ', 'latin1')
    const objStmRaw = Buffer.concat([objStmHeader, innerStreamObj])
    const objStmCompressed = deflateSync(objStmRaw, { level: 9 })
    const pdf = buildSingleStreamPdf(objStmCompressed, {
      extraDictEntries: `/Type /ObjStm /N 1 /First ${objStmHeader.length}`,
    })
    expect(pdf.length).toBeLessThan(4 * 1024)
    const result = await checkPdfExpansionBudget(pdf, TEN_MB)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toBe('invalid_compressed_stream')
  })

  it('blocks bombs when % appears inside a literal string on the same line as >> before stream', async () => {
    const compressed = deflateSync(Buffer.alloc(512 * 1024, 0x20), { level: 9 })
    const pdf = buildSingleStreamPdf(compressed, {
      extraDictEntries: '/Title (100%)',
    })
    const result = await checkPdfExpansionBudget(pdf, TEN_MB)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toBe('compression_ratio_exceeded')
  })

  it('blocks bombs with >32 fake N G obj tokens hidden inside a stream dictionary literal string', async () => {
    const compressed = deflateSync(Buffer.alloc(512 * 1024, 0x20), { level: 9 })
    const fakeObjs = ' 9 0 obj '.repeat(35)
    const pdf = buildSingleStreamPdf(compressed, {
      extraDictEntries: `/Pad (${fakeObjs} 9 0 obj << /A 1 %)\n`,
    })
    const result = await checkPdfExpansionBudget(pdf, TEN_MB)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toBe('compression_ratio_exceeded')
  })

  it('blocks inline-image bombs on /Subtype /Image streams, deep-nested BI dicts, and oversized unfiltered inline images', async () => {
    const innerBomb = deflateSync(Buffer.alloc(512 * 1024, 0x20), { level: 9 })
    const subtypeImageContent = Buffer.concat([
      Buffer.from('q BI /W 100 /H 100 /CS /G /BPC 8 /F /Fl ID ', 'latin1'),
      innerBomb,
      Buffer.from(' EI Q', 'latin1'),
    ])
    const subtypeImagePdf = buildSingleStreamPdf(subtypeImageContent, {
      filter: null,
      extraDictEntries: '/Subtype /Image',
    })
    expect((await checkPdfExpansionBudget(subtypeImagePdf, TEN_MB)).ok).toBe(false)

    const deepArray = '['.repeat(18) + '1' + ']'.repeat(18)
    const deepInlineContent = Buffer.concat([
      Buffer.from(`q BI /X ${deepArray} /W 100 /H 100 /F /Fl ID `, 'latin1'),
      innerBomb,
      Buffer.from(' EI Q', 'latin1'),
    ])
    const deepInlinePdf = buildSingleStreamPdf(deepInlineContent, { filter: null })
    const deepRes = await checkPdfExpansionBudget(deepInlinePdf, TEN_MB)
    expect(deepRes.ok).toBe(false)
    if (!deepRes.ok) expect(deepRes.reason).toBe('unresolved_filter')

    const unfilteredPixelBomb = buildSingleStreamPdf(
      Buffer.from('q BI /W 20000 /H 20000 /CS /RGB /BPC 8 ID A EI Q', 'latin1'),
      { filter: null },
    )
    const unfilteredRes = await checkPdfExpansionBudget(unfilteredPixelBomb, TEN_MB)
    expect(unfilteredRes.ok).toBe(false)
    if (!unfilteredRes.ok) expect(unfilteredRes.reason).toBe('expanded_size_exceeded')
  })

  it('avoids quadratic CPU stalls on single-line repeated stream and obj tokens', async () => {
    const singleLineStreams = Buffer.from(`%PDF-1.4\n${' stream'.repeat(30_000)}`, 'latin1')
    const t0 = Date.now()
    await checkPdfExpansionBudget(singleLineStreams, TEN_MB)
    expect(Date.now() - t0).toBeLessThan(1_000)

    const singleLineObjs = Buffer.from(`%PDF-1.4\n${' 1 0 obj'.repeat(30_000)}`, 'latin1')
    const t1 = Date.now()
    await checkPdfExpansionBudget(singleLineObjs, TEN_MB)
    expect(Date.now() - t1).toBeLessThan(1_000)
  })

  it('blocks inline DCTDecode COM-embedded FF D9 bypass and JPXDecode earlier fake SIZ in JP2 metadata box', async () => {
    // Inline JPEG with COM segment containing FF D9 before SOF0 (20000x20000)
    const jpegWithComEoi = Buffer.from([
      0xff, 0xd8, // SOI
      0xff, 0xfe, 0x00, 0x04, 0xff, 0xd9, // COM segment containing FF D9
      0xff, 0xc0, 0x00, 0x0b, 0x08, 0x4e, 0x20, 0x4e, 0x20, 0x01, 0x01, 0x11, 0x00, // SOF0 20000x20000
      0xff, 0xd9, // real EOI
    ])
    const inlineJpegStream = Buffer.concat([
      Buffer.from('q BI /W 1 /H 1 /F /DCT ID ', 'latin1'),
      jpegWithComEoi,
      Buffer.from(' EI Q', 'latin1'),
    ])
    const inlineJpegPdf = buildSingleStreamPdf(inlineJpegStream, { filter: null })
    const inlineRes = await checkPdfExpansionBudget(inlineJpegPdf, TEN_MB)
    expect(inlineRes.ok).toBe(false)
    if (!inlineRes.ok) expect(inlineRes.reason).toBe('expanded_size_exceeded')

    // Malformed DCTDecode missing SOF fails closed
    const badJpegPdf = buildSingleStreamPdf(Buffer.from([0xff, 0xd8, 0xff, 0xd9]), {
      filter: '/DCTDecode',
      extraDictEntries: '/Subtype /Image /Width 10 /Height 10',
    })
    expect((await checkPdfExpansionBudget(badJpegPdf, TEN_MB)).ok).toBe(false)

    // JP2 box container with fake 1x1 SIZ in a `uuid` metadata box before real 30000x30000 SIZ in `jp2c`
    const jp2Sig = Buffer.from([0x00, 0x00, 0x00, 0x0c, 0x6a, 0x50, 0x20, 0x20, 0x0d, 0x0a, 0x87, 0x0a])
    const fakeSiz = Buffer.alloc(44)
    fakeSiz[0] = 0xff
    fakeSiz[1] = 0x51
    fakeSiz.writeUInt16BE(41, 2)
    fakeSiz.writeUInt32BE(1, 6)
    fakeSiz.writeUInt32BE(1, 10)
    const uuidBox = Buffer.alloc(8 + fakeSiz.length)
    uuidBox.writeUInt32BE(uuidBox.length, 0)
    uuidBox.write('uuid', 4, 'latin1')
    fakeSiz.copy(uuidBox, 8)

    const realCodestream = Buffer.alloc(46)
    realCodestream[0] = 0xff
    realCodestream[1] = 0x4f // SOC
    realCodestream[2] = 0xff
    realCodestream[3] = 0x51 // SIZ
    realCodestream.writeUInt16BE(41, 4)
    realCodestream.writeUInt32BE(30_000, 8)
    realCodestream.writeUInt32BE(30_000, 12)
    const jp2cBox = Buffer.alloc(8 + realCodestream.length)
    jp2cBox.writeUInt32BE(jp2cBox.length, 0)
    jp2cBox.write('jp2c', 4, 'latin1')
    realCodestream.copy(jp2cBox, 8)

    const jpxContainerPdf = buildSingleStreamPdf(Buffer.concat([jp2Sig, uuidBox, jp2cBox]), {
      filter: '/JPXDecode',
      extraDictEntries: '/Subtype /Image /Width 1 /Height 1',
    })
    const jpxRes = await checkPdfExpansionBudget(jpxContainerPdf, TEN_MB)
    expect(jpxRes.ok).toBe(false)
    if (!jpxRes.ok) expect(jpxRes.reason).toBe('expanded_size_exceeded')
  })

  it('accepts legitimate PDFs with literal >> stream text, /ObjStm indirect DecodeParms, and incremental DecodeParms arrays', async () => {
    // 1. Literal text containing `>> stream` inside a verified content stream
    const textWithStreamLiteral = Buffer.from(
      'BT /F1 12 Tf 72 700 Td (Example: << /Filter /FlateDecode >> stream endstream) Tj ET',
      'latin1',
    )
    const literalPdf = buildSingleStreamPdf(textWithStreamLiteral, { filter: null })
    expect((await checkPdfExpansionBudget(literalPdf, TEN_MB)).ok).toBe(true)

    // 2. PDF 1.5+ where indirect /DecodeParms (object 10) lives in a trailing /Type /ObjStm
    const smallPayload = deflateSync(Buffer.from('BT /F1 12 Tf (Hello ObjStm) Tj ET', 'latin1'))
    const objStmHeader = Buffer.from('10 0 ', 'latin1')
    const objStmBody = Buffer.from('<< /Predictor 1 /Columns 10 >>', 'latin1')
    const objStmCompressed = deflateSync(Buffer.concat([objStmHeader, objStmBody]))
    const pdf15 = Buffer.concat([
      Buffer.from('%PDF-1.5\n', 'latin1'),
      Buffer.from(`4 0 obj\n<< /Length ${smallPayload.length} /Filter /FlateDecode /DecodeParms 10 0 R >>\nstream\n`, 'latin1'),
      smallPayload,
      Buffer.from('\nendstream\nendobj\n', 'latin1'),
      Buffer.from(
        `5 0 obj\n<< /Type /ObjStm /N 1 /First ${objStmHeader.length} /Length ${objStmCompressed.length} /Filter /FlateDecode >>\nstream\n`,
        'latin1',
      ),
      objStmCompressed,
      Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1'),
    ])
    expect((await checkPdfExpansionBudget(pdf15, TEN_MB)).ok).toBe(true)

    // 3. Incremental update re-emitting identical indirect /DecodeParms referenced in an array
    const incBase = buildSingleStreamPdf(smallPayload, {
      filter: '[/FlateDecode]',
      extraDictEntries: '/DecodeParms [5 0 R]',
      extraObjects: ['<< /Predictor 1 /Columns 10 >>'],
    })
    const incUpdated = Buffer.concat([
      incBase,
      Buffer.from('\n5 0 obj\n<< /Predictor 1 /Columns 10 >>\nendobj\n%%EOF\n', 'latin1'),
    ])
    expect((await checkPdfExpansionBudget(incUpdated, TEN_MB)).ok).toBe(true)
  })

  it('preserves inlineTail across tiny (<3 byte) zlib chunks so split BI tokens are caught', async () => {
    const innerBomb = deflateSync(Buffer.alloc(512 * 1024, 0x20), { level: 9 })
    // Build a multi-block stored zlib stream that emits `q `, `B`, `I`, `/W ...` in 1-byte chunks
    const { createDeflate, constants } = await import('node:zlib')
    const deflater = createDeflate()
    const parts: Buffer[] = []
    deflater.on('data', (chunk: Buffer) => parts.push(chunk))
    const done = new Promise<void>((resolve, reject) => {
      deflater.on('end', resolve)
      deflater.on('error', reject)
    })
    const flushWrite = (chunk: Buffer) =>
      new Promise<void>((resolve) => {
        deflater.write(chunk, () => deflater.flush(constants.Z_SYNC_FLUSH, resolve))
      })
    await flushWrite(Buffer.from('q ', 'latin1'))
    await flushWrite(Buffer.from('B', 'latin1'))
    await flushWrite(Buffer.from('I', 'latin1'))
    await flushWrite(Buffer.from('/W 100 /H 100 /F /Fl ID ', 'latin1'))
    await flushWrite(innerBomb)
    await flushWrite(Buffer.from(' EI Q', 'latin1'))
    deflater.end()
    await done

    const splitZlibPdf = buildSingleStreamPdf(Buffer.concat(parts))
    const result = await checkPdfExpansionBudget(splitZlibPdf, TEN_MB)
    expect(result.ok).toBe(false)
  })

  it('blocks comment-prefixed, comment-split, prefix-glued, and non-name-key stream dict bypasses', async () => {
    const bomb = deflateSync(Buffer.alloc(1024 * 1024, 0x20), { level: 9 })

    // Variant A: decoy `5 0 obj null` + comment-prefixed `% 5 0 obj /FlateDecode`
    const decoyBase = buildSingleStreamPdf(bomb, {
      filter: '5 0 R',
      extraObjects: ['null'],
    })
    const variantA = Buffer.concat([decoyBase, Buffer.from('\n% 5 0 obj /FlateDecode endobj\n', 'latin1')])
    expect((await checkPdfExpansionBudget(variantA, TEN_MB)).ok).toBe(false)

    // Variant A2: comment between G and obj (`5 0 %c\nobj`)
    const variantA2 = Buffer.concat([decoyBase, Buffer.from('\n5 0 %c\nobj /FlateDecode endobj\n', 'latin1')])
    expect((await checkPdfExpansionBudget(variantA2, TEN_MB)).ok).toBe(false)

    // Variant B: wrapper stream containing `4 0 %c\nobj` and `x4 0 obj`
    for (const innerHeader of ['4 0 %c\nobj\n', '% 4 0 obj\n', 'x4 0 obj\n']) {
      const wrapped = Buffer.concat([
        Buffer.from('%PDF-1.4\n99 0 obj\n<< >>\nstream\n', 'latin1'),
        Buffer.from(`${innerHeader}<< /Length ${bomb.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'),
        bomb,
        Buffer.from('\nendstream\nendobj\nendstream\nendobj\n%%EOF\n', 'latin1'),
      ])
      expect((await checkPdfExpansionBudget(wrapped, TEN_MB)).ok).toBe(false)
    }

    // Variant C: wrapper stream containing non-name key `0` inside `<< ... >>`
    const nonNameKey = Buffer.concat([
      Buffer.from('%PDF-1.4\n99 0 obj\n<< >>\nstream\n', 'latin1'),
      Buffer.from(`4 0 obj\n<< 0 /Length ${bomb.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'),
      bomb,
      Buffer.from('\nendstream\nendobj\nendstream\nendobj\n%%EOF\n', 'latin1'),
    ])
    expect((await checkPdfExpansionBudget(nonNameKey, TEN_MB)).ok).toBe(false)
  })

  it('blocks nested streams in multi-entry ObjStm even with unclosed entry-0 string and >256KB dict pad, and fails closed on unresolved /First', async () => {
    const bomb = deflateSync(Buffer.alloc(1024 * 1024, 0x20), { level: 9 })
    const entry0 = Buffer.from('(\n', 'latin1')
    const entry1 = Buffer.concat([
      Buffer.from(`<< /Pad (${'a'.repeat(270_000)}) /Length ${bomb.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'),
      bomb,
      Buffer.from('\nendstream', 'latin1'),
    ])
    const header = Buffer.from(`10 0 4 ${entry0.length} `, 'latin1')
    const objStmPayload = Buffer.concat([header, entry0, entry1])
    const pdf = buildSingleStreamPdf(objStmPayload, {
      filter: null,
      extraDictEntries: `/Type /ObjStm /N 2 /First ${header.length}`,
    })
    const res = await checkPdfExpansionBudget(pdf, TEN_MB)
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.reason).toBe('invalid_compressed_stream')

    // Unresolved /First fails closed
    const unresolvedObjStm = buildSingleStreamPdf(Buffer.from('10 0 << /A 1 >>', 'latin1'), {
      filter: null,
      extraDictEntries: '/Type /ObjStm /N 1 /First 99 0 R',
    })
    const unresolvedRes = await checkPdfExpansionBudget(unresolvedObjStm, TEN_MB)
    expect(unresolvedRes.ok).toBe(false)
    if (!unresolvedRes.ok) expect(unresolvedRes.reason).toBe('unresolved_filter')
  })

  it('charges multi-stream PredictorStream working-buffer amplification to cumulative budget and ratio caps', async () => {
    const tinyFlate = deflateSync(Buffer.from([0x00, 0x20]))
    const streams = Array.from({ length: 20 }, (_, i) =>
      Buffer.concat([
        Buffer.from(
          `${i + 1} 0 obj\n<< /Length ${tinyFlate.length} /Filter /FlateDecode /DecodeParms << /Predictor 12 /Columns 500000 >> >>\nstream\n`,
          'latin1',
        ),
        tinyFlate,
        Buffer.from('\nendstream\nendobj\n', 'latin1'),
      ]),
    )
    const pdf = Buffer.concat([Buffer.from('%PDF-1.4\n', 'latin1'), ...streams, Buffer.from('%%EOF\n', 'latin1')])
    const res = await checkPdfExpansionBudget(pdf, 1024 * 1024)
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(['expanded_size_exceeded', 'compression_ratio_exceeded']).toContain(res.reason)
    }
  })

  it('blocks JPEG DNL (0xFFDC) pixel bombs and rejects zero-height SOF without DNL', async () => {
    // SOF0 32000x1 followed by SOS + DNL (FF DC 00 04 FF FF => height 65535 => ~2.1B pixels)
    const dnlBombJpeg = Buffer.from([
      0xff, 0xd8, // SOI
      0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x01, 0x7d, 0x00, 0x01, 0x01, 0x11, 0x00, // SOF0 32000x1
      0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, // SOS
      0xff, 0xdc, 0x00, 0x04, 0xff, 0xff, // DNL height = 65535
      0xff, 0xd9, // EOI
    ])
    const dnlPdf = buildSingleStreamPdf(dnlBombJpeg, {
      filter: '/DCTDecode',
      extraDictEntries: '/Subtype /Image /Width 10 /Height 10',
    })
    const dnlRes = await checkPdfExpansionBudget(dnlPdf, TEN_MB)
    expect(dnlRes.ok).toBe(false)
    if (!dnlRes.ok) expect(dnlRes.reason).toBe('expanded_size_exceeded')

    // Zero-height SOF0 without DNL fails closed
    const zeroHeightJpeg = Buffer.from([
      0xff, 0xd8,
      0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x00, 0x00, 0x10, 0x01, 0x01, 0x11, 0x00,
      0xff, 0xd9,
    ])
    const zeroHeightPdf = buildSingleStreamPdf(zeroHeightJpeg, {
      filter: '/DCTDecode',
      extraDictEntries: '/Subtype /Image /Width 16 /Height 16',
    })
    expect((await checkPdfExpansionBudget(zeroHeightPdf, TEN_MB)).ok).toBe(false)
  })

  it('avoids quadratic CPU stalls on repeated BI unclosed strings, % stream lines, and bare streams', async () => {
    const repeatedBi = buildSingleStreamPdf(Buffer.from('BI /A ( '.repeat(25_000), 'latin1'), { filter: null })
    const t0 = Date.now()
    await checkPdfExpansionBudget(repeatedBi, TEN_MB)
    expect(Date.now() - t0).toBeLessThan(1_000)

    const repeatedCommentStreams = Buffer.from(`%PDF-1.4\n${'% stream\n'.repeat(30_000)}`, 'latin1')
    const t1 = Date.now()
    await checkPdfExpansionBudget(repeatedCommentStreams, TEN_MB)
    expect(Date.now() - t1).toBeLessThan(1_000)

    const repeatedBareStreams = Buffer.from(`%PDF-1.4\n${'<< >> stream\n\nendstream\n'.repeat(8_000)}`, 'latin1')
    const t2 = Date.now()
    const bareRes = await checkPdfExpansionBudget(repeatedBareStreams, TEN_MB)
    expect(Date.now() - t2).toBeLessThan(1_000)
    expect(bareRes.ok).toBe(false)
    if (!bareRes.ok) expect(bareRes.reason).toBe('too_many_streams')
  })

  it('accepts legitimate tagged PDFs with deeply nested non-stream /StructTreeRoot dicts and literal obj text in large streams', async () => {
    const deepStruct = '<< /K [ '.repeat(20) + '<< /Type /StructElem >>' + ' ] >>'.repeat(20)
    const taggedPdf = Buffer.from(
      `%PDF-1.7\n1 0 obj\n<< /Type /Catalog /StructTreeRoot 2 0 R >>\nendobj\n2 0 obj\n${deepStruct}\nendobj\n%%EOF\n`,
      'latin1',
    )
    expect((await checkPdfExpansionBudget(taggedPdf, TEN_MB)).ok).toBe(true)

    const largeStreamWithFakeBadObjs = Buffer.concat([
      Buffer.from('BT (', 'latin1'),
      Buffer.from('1 0 obj << bad '.repeat(20), 'latin1'),
      Buffer.alloc(600 * 1024, 0x41),
      Buffer.from(') Tj ET', 'latin1'),
    ])
    const largeTextPdf = buildSingleStreamPdf(largeStreamWithFakeBadObjs, { filter: null })
    expect((await checkPdfExpansionBudget(largeTextPdf, TEN_MB)).ok).toBe(true)
  })

  it('evaluates all remaining pending ObjStms after fixpoint passes so a trailing bomb ObjStm is never dropped', async () => {
    const bomb = deflateSync(Buffer.alloc(1024 * 1024, 0x20), { level: 9 })
    const mkObjStm = (objNum: number, nRef: string, body: Buffer, filter = '') =>
      Buffer.concat([
        Buffer.from(
          `${objNum} 0 obj\n<< /Type /ObjStm /N ${nRef} /First 4 /Length ${body.length}${filter} >>\nstream\n`,
          'latin1',
        ),
        body,
        Buffer.from('\nendstream\nendobj\n', 'latin1'),
      ])
    // Chain 14 -> 13 -> 12 -> 11 unlocks object 100 (= 1), which unlocks both clean ObjStm 10 and bomb ObjStm 4
    const clean10 = mkObjStm(10, '100 0 R', Buffer.from('20 0 1', 'latin1'))
    const bomb4 = mkObjStm(4, '100 0 R', bomb, ' /Filter /FlateDecode')
    const mkChained = (objNum: number, nRef: string, payloadStr: string, first: number) =>
      Buffer.from(
        `${objNum} 0 obj\n<< /Type /ObjStm /N ${nRef} /First ${first} /Length ${payloadStr.length} >>\nstream\n${payloadStr}\nendstream\nendobj\n`,
        'latin1',
      )
    const pdf = Buffer.concat([
      Buffer.from('%PDF-1.5\n', 'latin1'),
      clean10,
      bomb4,
      mkChained(11, '101 0 R', '100 0 1', 6),
      mkChained(12, '102 0 R', '101 0 1', 6),
      mkChained(13, '103 0 R', '102 0 1', 6),
      mkChained(14, '1', '103 0 1', 6),
      Buffer.from('%%EOF\n', 'latin1'),
    ])
    const res = await checkPdfExpansionBudget(pdf, TEN_MB)
    expect(res.ok).toBe(false)
  })

  it('blocks wrapper-embedded bombs after decoy unclosed hex string, stray dict delimiters, and bare << after deep nesting', async () => {
    const bomb = deflateSync(Buffer.alloc(1024 * 1024, 0x20), { level: 9 })

    // Decoy unclosed hex string before valid stream object inside wrapper
    const decoyHexPdf = Buffer.concat([
      Buffer.from('%PDF-1.4\n99 0 obj\n<< >>\nstream\n', 'latin1'),
      Buffer.from('10 0 obj << /K [ <\n', 'latin1'),
      Buffer.from(`4 0 obj << /ID <01> /Length ${bomb.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'),
      bomb,
      Buffer.from('\nendstream\nendobj\nendstream\nendobj\n%%EOF\n', 'latin1'),
    ])
    expect((await checkPdfExpansionBudget(decoyHexPdf, TEN_MB)).ok).toBe(false)

    // Five pdfjs-dist malformed-dict variants inside wrapper stream
    const deep18 = '['.repeat(18) + '1' + ']'.repeat(18)
    const variants = [
      `] /Length ${bomb.length} /Filter /FlateDecode`,
      `/A ] /Length ${bomb.length} /Filter /FlateDecode`,
      `/A > /Length ${bomb.length} /Filter /FlateDecode`,
      `/A >> /Length ${bomb.length} /Filter /FlateDecode`,
      `/Deep ${deep18} << /Length ${bomb.length} /Filter /FlateDecode`,
    ]
    for (const dictBody of variants) {
      const wrapped = Buffer.concat([
        Buffer.from('%PDF-1.4\n99 0 obj\n<< >>\nstream\n', 'latin1'),
        Buffer.from(`4 0 obj << ${dictBody} >>\nstream\n`, 'latin1'),
        bomb,
        Buffer.from('\nendstream\nendobj\nendstream\nendobj\n%%EOF\n', 'latin1'),
      ])
      expect((await checkPdfExpansionBudget(wrapped, TEN_MB)).ok).toBe(false)
    }
  })

  it('blocks paren-prefixed inter-token comments, obj<digits> inline ints, and duplicate-offset ObjStm CPU stalls', async () => {
    const bomb = deflateSync(Buffer.alloc(1024 * 1024, 0x20), { level: 9 })

    // Paren before `%c\n` hiding indirect `/Filter` and wrapper stream headers
    const decoyBase = buildSingleStreamPdf(bomb, { filter: '5 0 R', extraObjects: ['null'] })
    const parenIndirect = Buffer.concat([decoyBase, Buffer.from('\n( 5 0 %c\nobj\n/FlateDecode\nendobj\n', 'latin1')])
    expect((await checkPdfExpansionBudget(parenIndirect, TEN_MB)).ok).toBe(false)

    const multiPercentIndirect = Buffer.concat([
      decoyBase,
      Buffer.from('\n% foo 5 0 %a %b\nobj\n/FlateDecode\nendobj\n', 'latin1'),
    ])
    expect((await checkPdfExpansionBudget(multiPercentIndirect, TEN_MB)).ok).toBe(false)

    const parenWrapper = Buffer.concat([
      Buffer.from('%PDF-1.4\n99 0 obj\n<< >>\nstream\n', 'latin1'),
      Buffer.from(`( 4 0 %c\nobj\n<< /Length ${bomb.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'),
      bomb,
      Buffer.from('\nendstream\nendobj\nendstream\nendobj\n%%EOF\n', 'latin1'),
    ])
    expect((await checkPdfExpansionBudget(parenWrapper, TEN_MB)).ok).toBe(false)

    // `5 0 obj5000000` (pdfjs-dist fetchUncompressed parseInt quirk) for PredictorStream /Columns
    const tinyFlate = deflateSync(Buffer.from([0x00, 0x20]))
    const objDigitsBase = buildSingleStreamPdf(tinyFlate, {
      extraDictEntries: '/DecodeParms << /Predictor 12 /Columns 5 0 R /Colors 4 /BitsPerComponent 8 >>',
      extraObjects: ['10'],
    })
    const objDigitsBomb = Buffer.concat([objDigitsBase, Buffer.from('\n5 0 obj5000000\nendobj\n', 'latin1')])
    expect((await checkPdfExpansionBudget(objDigitsBomb, 1024 * 1024)).ok).toBe(false)

    // Duplicate relOffset=0 across 4000 ObjStm entries must not stall quadratically
    const dupHeader = Array.from({ length: 4_000 }, (_, i) => `${i + 10} 0`).join(' ') + ' '
    const dupBody = '1 ' + ' '.repeat(100_000)
    const dupPayload = Buffer.from(dupHeader + dupBody, 'latin1')
    const dupObjStmPdf = buildSingleStreamPdf(dupPayload, {
      filter: null,
      extraDictEntries: `/Type /ObjStm /N 4000 /First ${dupHeader.length}`,
    })
    const t0 = Date.now()
    const dupRes = await checkPdfExpansionBudget(dupObjStmPdf, TEN_MB)
    expect(Date.now() - t0).toBeLessThan(1_000)
    expect(dupRes.ok).toBe(true)
  })

  it('memoizes and deduplicates nested duplicate indirect references (top-level and ObjStm) without fan-out blowup', async () => {
    const repeat = 50
    const buildNestedDupChain = (leaf: string): Buffer => {
      const chunks: string[] = []
      for (let i = 0; i < repeat; i += 1) chunks.push('10 0 obj\n11 0 R\nendobj\n')
      for (let i = 0; i < repeat; i += 1) chunks.push('11 0 obj\n12 0 R\nendobj\n')
      for (let i = 0; i < repeat; i += 1) chunks.push('12 0 obj\n13 0 R\nendobj\n')
      for (let i = 0; i < repeat; i += 1) chunks.push(`13 0 obj\n${leaf}\nendobj\n`)
      return Buffer.from(chunks.join(''), 'latin1')
    }

    // 50^4 = 6,250,000 naive paths: benign stream completes quickly without array spread overflow
    const benignCompressed = deflateSync(Buffer.from('BT /F1 12 Tf (Safe) Tj ET', 'latin1'))
    const benignPdf = Buffer.concat([
      Buffer.from(`%PDF-1.4\n1 0 obj\n<< /Length ${benignCompressed.length} /Filter 10 0 R >>\nstream\n`, 'latin1'),
      benignCompressed,
      Buffer.from('\nendstream\nendobj\n', 'latin1'),
      buildNestedDupChain('/FlateDecode'),
      Buffer.from('%%EOF\n', 'latin1'),
    ])
    const t0 = Date.now()
    const benignRes = await checkPdfExpansionBudget(benignPdf, TEN_MB)
    expect(Date.now() - t0).toBeLessThan(1_000)
    expect(benignRes.ok).toBe(true)

    // Same 50^4 duplicate reference graph hiding a Flate bomb still catches the bomb quickly
    const bomb = deflateSync(Buffer.alloc(1024 * 1024, 0x20), { level: 9 })
    const bombPdf = Buffer.concat([
      Buffer.from(`%PDF-1.4\n1 0 obj\n<< /Length ${bomb.length} /Filter 10 0 R >>\nstream\n`, 'latin1'),
      bomb,
      Buffer.from('\nendstream\nendobj\n', 'latin1'),
      buildNestedDupChain('/FlateDecode'),
      Buffer.from('%%EOF\n', 'latin1'),
    ])
    const t1 = Date.now()
    const bombRes = await checkPdfExpansionBudget(bombPdf, TEN_MB)
    expect(Date.now() - t1).toBeLessThan(1_000)
    expect(bombRes.ok).toBe(false)
    if (!bombRes.ok) {
      expect(['compression_ratio_exceeded', 'expanded_size_exceeded']).toContain(bombRes.reason)
    }

    // Same 50^4 duplicate reference graph stored inside /Type /ObjStm (objStmByKey path)
    const objStmBodyParts = ['11 0 R ', '12 0 R ', '13 0 R ', '/FlateDecode ']
    const bodyOffsets: number[] = []
    let bodyCursor = 0
    for (const part of objStmBodyParts) {
      bodyOffsets.push(bodyCursor)
      bodyCursor += part.length
    }
    const headerEntries: string[] = []
    for (let i = 0; i < repeat; i += 1) headerEntries.push(`10 ${bodyOffsets[0]}`)
    for (let i = 0; i < repeat; i += 1) headerEntries.push(`11 ${bodyOffsets[1]}`)
    for (let i = 0; i < repeat; i += 1) headerEntries.push(`12 ${bodyOffsets[2]}`)
    for (let i = 0; i < repeat; i += 1) headerEntries.push(`13 ${bodyOffsets[3]}`)
    const objStmHeader = headerEntries.join(' ') + ' '
    const objStmPayload = Buffer.from(objStmHeader + objStmBodyParts.join(''), 'latin1')
    const objStmBombPdf = Buffer.concat([
      Buffer.from(
        `%PDF-1.5\n2 0 obj\n<< /Type /ObjStm /N ${repeat * 4} /First ${objStmHeader.length} /Length ${objStmPayload.length} >>\nstream\n`,
        'latin1',
      ),
      objStmPayload,
      Buffer.from('\nendstream\nendobj\n', 'latin1'),
      Buffer.from(`1 0 obj\n<< /Length ${bomb.length} /Filter 10 0 R >>\nstream\n`, 'latin1'),
      bomb,
      Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1'),
    ])
    const t2 = Date.now()
    const objStmBombRes = await checkPdfExpansionBudget(objStmBombPdf, TEN_MB)
    expect(Date.now() - t2).toBeLessThan(1_000)
    expect(objStmBombRes.ok).toBe(false)
    if (!objStmBombRes.ok) {
      expect(['compression_ratio_exceeded', 'expanded_size_exceeded']).toContain(objStmBombRes.reason)
    }
  })

  it('fails closed with typed too_many_indirect_references when candidate or work budgets are exceeded', async () => {
    const tiny = deflateSync(Buffer.from('ok', 'latin1'))

    // 1. Candidate cap: 10 -> 100..109 -> 10 distinct numbers each (100 distinct leaves > 64)
    const distinctChunks: string[] = []
    for (let i = 0; i < 10; i += 1) {
      distinctChunks.push(`10 0 obj\n${100 + i} 0 R\nendobj\n`)
      for (let j = 0; j < 10; j += 1) {
        distinctChunks.push(`${100 + i} 0 obj\n${i * 10 + j + 1}\nendobj\n`)
      }
    }
    const candidateOverflowPdf = Buffer.concat([
      Buffer.from(`%PDF-1.4\n1 0 obj\n<< /Length 10 0 R /Filter /FlateDecode >>\nstream\n`, 'latin1'),
      tiny,
      Buffer.from('\nendstream\nendobj\n', 'latin1'),
      Buffer.from(distinctChunks.join(''), 'latin1'),
      Buffer.from('%%EOF\n', 'latin1'),
    ])
    const candRes = await checkPdfExpansionBudget(candidateOverflowPdf, TEN_MB)
    expect(candRes.ok).toBe(false)
    if (!candRes.ok) {
      expect(candRes.reason).toBe('too_many_indirect_references')
    }

    // 2. Shared work cap: single unique leaf (/FlateDecode), but > 32,768 duplicate definitions
    const workChunks: string[] = []
    for (let i = 0; i < 9_000; i += 1) workChunks.push('10 0 obj\n11 0 R\nendobj\n')
    for (let i = 0; i < 9_000; i += 1) workChunks.push('11 0 obj\n12 0 R\nendobj\n')
    for (let i = 0; i < 9_000; i += 1) workChunks.push('12 0 obj\n13 0 R\nendobj\n')
    for (let i = 0; i < 9_000; i += 1) workChunks.push('13 0 obj\n/FlateDecode\nendobj\n')
    const workOverflowPdf = Buffer.concat([
      Buffer.from(`%PDF-1.4\n1 0 obj\n<< /Length ${tiny.length} /Filter 10 0 R >>\nstream\n`, 'latin1'),
      tiny,
      Buffer.from('\nendstream\nendobj\n', 'latin1'),
      Buffer.from(workChunks.join(''), 'latin1'),
      Buffer.from('%%EOF\n', 'latin1'),
    ])
    const t0 = Date.now()
    const workRes = await checkPdfExpansionBudget(workOverflowPdf, TEN_MB)
    expect(Date.now() - t0).toBeLessThan(1_000)
    expect(workRes.ok).toBe(false)
    if (!workRes.ok) {
      expect(workRes.reason).toBe('too_many_indirect_references')
    }

    // 3. Budget rejection on /Type (isObjStmDict), /Subtype (isImageXObjectDict), and /ObjStm candidates must not be swallowed
    const typeOverflowPdf = Buffer.concat([
      Buffer.from(`%PDF-1.4\n1 0 obj\n<< /Type 10 0 R /Length ${tiny.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'),
      tiny,
      Buffer.from('\nendstream\nendobj\n', 'latin1'),
      Buffer.from(distinctChunks.join(''), 'latin1'),
      Buffer.from('%%EOF\n', 'latin1'),
    ])
    const typeRes = await checkPdfExpansionBudget(typeOverflowPdf, TEN_MB)
    expect(typeRes.ok).toBe(false)
    if (!typeRes.ok) {
      expect(typeRes.reason).toBe('too_many_indirect_references')
    }

    const subtypeOverflowPdf = Buffer.concat([
      Buffer.from(`%PDF-1.4\n1 0 obj\n<< /Subtype 10 0 R /Length ${tiny.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'),
      tiny,
      Buffer.from('\nendstream\nendobj\n', 'latin1'),
      Buffer.from(distinctChunks.join(''), 'latin1'),
      Buffer.from('%%EOF\n', 'latin1'),
    ])
    const subtypeRes = await checkPdfExpansionBudget(subtypeOverflowPdf, TEN_MB)
    expect(subtypeRes.ok).toBe(false)
    if (!subtypeRes.ok) {
      expect(subtypeRes.reason).toBe('too_many_indirect_references')
    }

    // 4. Candidate cap via /ObjStm (objStmByKey): 80 distinct leaves for object 10
    const objStmDistinctHeader: string[] = []
    const objStmDistinctBody: string[] = []
    let cursor = 0
    for (let i = 0; i < 80; i += 1) {
      const token = `${i + 1} `
      objStmDistinctHeader.push(`10 ${cursor}`)
      objStmDistinctBody.push(token)
      cursor += token.length
    }
    const distinctHeaderStr = objStmDistinctHeader.join(' ') + ' '
    const distinctObjStmPayload = Buffer.from(distinctHeaderStr + objStmDistinctBody.join(''), 'latin1')
    const objStmCandidateOverflowPdf = Buffer.concat([
      Buffer.from(
        `%PDF-1.5\n2 0 obj\n<< /Type /ObjStm /N 80 /First ${distinctHeaderStr.length} /Length ${distinctObjStmPayload.length} >>\nstream\n`,
        'latin1',
      ),
      distinctObjStmPayload,
      Buffer.from('\nendstream\nendobj\n', 'latin1'),
      Buffer.from(`1 0 obj\n<< /Length 10 0 R /Filter /FlateDecode >>\nstream\n`, 'latin1'),
      tiny,
      Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1'),
    ])
    const objStmCandRes = await checkPdfExpansionBudget(objStmCandidateOverflowPdf, TEN_MB)
    expect(objStmCandRes.ok).toBe(false)
    if (!objStmCandRes.ok) {
      expect(objStmCandRes.reason).toBe('too_many_indirect_references')
    }
  })

  it('honors AbortSignal cancellation during indirect-reference resolution', async () => {
    const tiny = deflateSync(Buffer.from('ok', 'latin1'))
    const dupChunks: string[] = []
    for (let i = 0; i < 200; i += 1) dupChunks.push('10 0 obj\n11 0 R\nendobj\n')
    for (let i = 0; i < 200; i += 1) dupChunks.push('11 0 obj\n/FlateDecode\nendobj\n')
    const pdf = Buffer.concat([
      Buffer.from(`%PDF-1.4\n1 0 obj\n<< /Length ${tiny.length} /Filter 10 0 R >>\nstream\n`, 'latin1'),
      tiny,
      Buffer.from('\nendstream\nendobj\n', 'latin1'),
      Buffer.from(dupChunks.join(''), 'latin1'),
      Buffer.from('%%EOF\n', 'latin1'),
    ])

    let checks = 0
    const controller = new AbortController()
    const flippingSignal = new Proxy(controller.signal, {
      get(target, prop, receiver) {
        if (prop === 'aborted') {
          checks += 1
          if (checks >= 25) return true
          return false
        }
        const value = Reflect.get(target, prop, receiver)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })

    const res = await checkPdfExpansionBudget(pdf, TEN_MB, { signal: flippingSignal })
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.reason).toBe('aborted')
    }
  })

  it('exposes typed PdfExpansionBudgetExceededError metadata', () => {
    const error = new PdfExpansionBudgetExceededError('compression_ratio_exceeded', TEN_MB, 16 * 1024 * 1024)
    expect(error).toBeInstanceOf(Error)
    expect(error.code).toBe('pdf_expansion_budget_exceeded')
    expect(error.reason).toBe('compression_ratio_exceeded')
    expect(error.maxBytes).toBe(TEN_MB)
  })

  describe('nested Form XObject Do invocation budget', () => {
    function buildRawPdf(objects: Array<{ objNum: number; body: Buffer }>, rootObjNum = 1): Buffer {
      const parts: Buffer[] = [Buffer.from('%PDF-1.4\n', 'latin1')]
      const offsets = new Map<number, number>()
      let cursor = parts[0].length
      let maxObjNum = 0

      for (const obj of objects) {
        offsets.set(obj.objNum, cursor)
        if (obj.objNum > maxObjNum) maxObjNum = obj.objNum
        const header = Buffer.from(`${obj.objNum} 0 obj\n`, 'latin1')
        const footer = Buffer.from('\nendobj\n', 'latin1')
        parts.push(header, obj.body, footer)
        cursor += header.length + obj.body.length + footer.length
      }

      const xrefOffset = cursor
      let xref = `xref\n0 ${maxObjNum + 1}\n0000000000 65535 f \n`
      for (let i = 1; i <= maxObjNum; i += 1) {
        const offset = offsets.get(i)
        xref += offset !== undefined
          ? `${String(offset).padStart(10, '0')} 00000 n \n`
          : '0000000000 65535 f \n'
      }
      const trailer = `trailer\n<< /Size ${maxObjNum + 1} /Root ${rootObjNum} 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`
      parts.push(Buffer.from(xref + trailer, 'latin1'))
      return Buffer.concat(parts)
    }

    function makeStreamBody(dictExtra: string, payload: Buffer, compress = false): Buffer {
      const streamData = compress ? deflateSync(payload, { level: 9 }) : payload
      const filterPart = compress ? ' /Filter /FlateDecode' : ''
      const dictPrefix = dictExtra ? `${dictExtra} ` : ''
      return Buffer.concat([
        Buffer.from(`<< ${dictPrefix}/Length ${streamData.length}${filterPart} >>\nstream\n`, 'latin1'),
        streamData,
        Buffer.from('\nendstream', 'latin1'),
      ])
    }

    function buildNestedFormsPdf(
      levels: number,
      drawsPerLevel: number,
      options: { inheritResources?: boolean; compress?: boolean; parentResources?: boolean } = {},
    ): Buffer {
      const inheritResources = options.inheritResources === true
      const compress = options.compress === true
      const parentResources = options.parentResources === true
      const objects: Array<{ objNum: number; body: Buffer }> = []

      // Object 1: Catalog, 2: Pages, 3: Page, 4: Page Contents, 5..5+levels-1: Forms
      const formObjStart = 5
      const allXObjEntries = Array.from(
        { length: levels },
        (_, idx) => `/F${idx + 1} ${formObjStart + idx} 0 R`,
      ).join(' ')
      const fontDict = '/Font << /Helv << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> >>'
      const pageResources = `<< ${fontDict} /XObject << ${inheritResources ? allXObjEntries : `/F1 ${formObjStart} 0 R`} >> >>`

      objects.push({ objNum: 1, body: Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1') })
      objects.push({
        objNum: 2,
        body: Buffer.from(
          parentResources
            ? `<< /Type /Pages /Kids [3 0 R] /Count 1 /Resources ${pageResources} >>`
            : '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
          'latin1',
        ),
      })
      objects.push({
        objNum: 3,
        body: Buffer.from(
          parentResources
            ? '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R >>'
            : `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources ${pageResources} >>`,
          'latin1',
        ),
      })

      const pageContent = Buffer.from(
        Array.from({ length: drawsPerLevel }, () => 'q /F1 Do Q').join('\n'),
        'latin1',
      )
      objects.push({ objNum: 4, body: makeStreamBody('', pageContent, compress) })

      for (let level = 0; level < levels; level += 1) {
        const objNum = formObjStart + level
        const isLeaf = level === levels - 1
        const nextName = `/F${level + 2}`
        const nextObjNum = formObjStart + level + 1
        const content = isLeaf
          ? Buffer.from('BT /Helv 12 Tf 72 700 Td (leaf) Tj ET', 'latin1')
          : Buffer.from(Array.from({ length: drawsPerLevel }, () => `q ${nextName} Do Q`).join('\n'), 'latin1')
        const ownResources = inheritResources
          ? ''
          : isLeaf
            ? ` /Resources << ${fontDict} >>`
            : ` /Resources << /XObject << ${nextName} ${nextObjNum} 0 R >> >>`
        objects.push({
          objNum,
          body: makeStreamBody(`/Type /XObject /Subtype /Form /BBox [0 0 100 100]${ownResources}`, content, compress),
        })
      }

      return buildRawPdf(objects)
    }

    afterEach(() => {
      delete process.env.OM_ATTACHMENT_PDF_MAX_FORM_INVOCATIONS
    })

    it('rejects a 3x13 nested Form XObject PDF quickly with too_many_form_invocations', async () => {
      const pdf = buildNestedFormsPdf(3, 13)
      expect(pdf.length).toBeLessThan(2_500)
      const startedAt = Date.now()
      const result = await checkPdfExpansionBudget(pdf, TEN_MB)
      const elapsedMs = Date.now() - startedAt

      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.reason).toBe('too_many_form_invocations')
      }
      expect(elapsedMs).toBeLessThan(1_000)
    })

    it('rejects a 5x10 exponential nested Form XObject PDF immediately via memoization', async () => {
      const pdf = buildNestedFormsPdf(5, 10)
      expect(pdf.length).toBeLessThan(3_000)
      const startedAt = Date.now()
      const result = await checkPdfExpansionBudget(pdf, TEN_MB)
      const elapsedMs = Date.now() - startedAt

      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.reason).toBe('too_many_form_invocations')
      }
      expect(elapsedMs).toBeLessThan(500)
    })

    it('rejects nested Form XObjects that inherit caller /Resources (from Page or parent /Pages) and compressed streams', async () => {
      const inheritedPdf = buildNestedFormsPdf(3, 13, { inheritResources: true, parentResources: true })
      const inheritedRes = await checkPdfExpansionBudget(inheritedPdf, TEN_MB)
      expect(inheritedRes.ok).toBe(false)
      if (!inheritedRes.ok) {
        expect(inheritedRes.reason).toBe('too_many_form_invocations')
      }

      const compressedPdf = buildNestedFormsPdf(3, 13, { inheritResources: true, compress: true })
      const compressedRes = await checkPdfExpansionBudget(compressedPdf, TEN_MB)
      expect(compressedRes.ok).toBe(false)
      if (!compressedRes.ok) {
        expect(compressedRes.reason).toBe('too_many_form_invocations')
      }
    })

    it('rejects self-cyclic and mutually cyclic Form XObjects safely without infinite recursion', async () => {
      // Self-cycle: Page -> /F1 -> /F1 (inheriting Page /Resources)
      const selfCyclicPdf = buildRawPdf([
        { objNum: 1, body: Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1') },
        { objNum: 2, body: Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'latin1') },
        {
          objNum: 3,
          body: Buffer.from(
            '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /XObject << /F1 5 0 R >> >> >>',
            'latin1',
          ),
        },
        { objNum: 4, body: makeStreamBody('', Buffer.from('/F1 Do', 'latin1')) },
        { objNum: 5, body: makeStreamBody('/Type /XObject /Subtype /Form /BBox [0 0 10 10]', Buffer.from('/F1 Do', 'latin1')) },
      ])
      const selfRes = await checkPdfExpansionBudget(selfCyclicPdf, TEN_MB)
      expect(selfRes.ok).toBe(false)
      if (!selfRes.ok) expect(selfRes.reason).toBe('too_many_form_invocations')

      // Mutual cycle: Page -> /F1 -> /F2 -> /F1 (each with its own /Resources)
      const mutualCyclicPdf = buildRawPdf([
        { objNum: 1, body: Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1') },
        { objNum: 2, body: Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'latin1') },
        {
          objNum: 3,
          body: Buffer.from(
            '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /XObject << /F1 5 0 R >> >> >>',
            'latin1',
          ),
        },
        { objNum: 4, body: makeStreamBody('', Buffer.from('/F1 Do', 'latin1')) },
        {
          objNum: 5,
          body: makeStreamBody(
            '/Type /XObject /Subtype /Form /BBox [0 0 10 10] /Resources << /XObject << /F2 6 0 R >> >>',
            Buffer.from('/F2 Do', 'latin1'),
          ),
        },
        {
          objNum: 6,
          body: makeStreamBody(
            '/Type /XObject /Subtype /Form /BBox [0 0 10 10] /Resources << /XObject << /F1 5 0 R >> >>',
            Buffer.from('/F1 Do', 'latin1'),
          ),
        },
      ])
      const mutualRes = await checkPdfExpansionBudget(mutualCyclicPdf, TEN_MB)
      expect(mutualRes.ok).toBe(false)
      if (!mutualRes.ok) expect(mutualRes.reason).toBe('too_many_form_invocations')
    })

    it('allows a 1x40 flat Form XObject PDF and small 3x2 nested forms within budget', async () => {
      const flatPdf = buildNestedFormsPdf(1, 40)
      const flatRes = await checkPdfExpansionBudget(flatPdf, TEN_MB)
      expect(flatRes.ok).toBe(true)

      const smallNestedPdf = buildNestedFormsPdf(3, 2)
      const smallRes = await checkPdfExpansionBudget(smallNestedPdf, TEN_MB)
      expect(smallRes.ok).toBe(true)
    })

    it('counts Do operators split across concatenated /Contents stream arrays and ignores literal strings/comments', async () => {
      const splitPdf = buildRawPdf([
        { objNum: 1, body: Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1') },
        { objNum: 2, body: Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'latin1') },
        {
          objNum: 3,
          body: Buffer.from(
            '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents [4 0 R 5 0 R] /Resources << /XObject << /F1 6 0 R /F2 7 0 R /F3 8 0 R >> >> >>',
            'latin1',
          ),
        },
        { objNum: 4, body: makeStreamBody('', Buffer.from('q /F1 ', 'latin1')) },
        { objNum: 5, body: makeStreamBody('', Buffer.from('Do Q', 'latin1')) },
        { objNum: 6, body: makeStreamBody('/Type /XObject /Subtype /Form /BBox [0 0 10 10]', Buffer.from('/F2 Do '.repeat(40), 'latin1')) },
        { objNum: 7, body: makeStreamBody('/Type /XObject /Subtype /Form /BBox [0 0 10 10]', Buffer.from('/F3 Do '.repeat(40), 'latin1')) },
        { objNum: 8, body: makeStreamBody('/Type /XObject /Subtype /Form /BBox [0 0 10 10]', Buffer.from('BT (x) Tj ET', 'latin1')) },
      ])
      const splitRes = await checkPdfExpansionBudget(splitPdf, TEN_MB)
      expect(splitRes.ok).toBe(false)
      if (!splitRes.ok) expect(splitRes.reason).toBe('too_many_form_invocations')

      // Literal strings and comments containing `/F1 Do` must not trigger false positives
      const literalOnlyPdf = buildRawPdf([
        { objNum: 1, body: Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1') },
        { objNum: 2, body: Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'latin1') },
        {
          objNum: 3,
          body: Buffer.from(
            '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /XObject << /F1 5 0 R >> >> >>',
            'latin1',
          ),
        },
        {
          objNum: 4,
          body: makeStreamBody(
            '',
            Buffer.from(`BT (${'/F1 Do '.repeat(2_000)}) Tj ET\n% ${'/F1 Do '.repeat(2_000)}\n`, 'latin1'),
          ),
        },
        { objNum: 5, body: makeStreamBody('/Type /XObject /Subtype /Form /BBox [0 0 10 10]', Buffer.from('/F1 Do', 'latin1')) },
      ])
      expect((await checkPdfExpansionBudget(literalOnlyPdf, TEN_MB)).ok).toBe(true)
    })

    it('supports OM_ATTACHMENT_PDF_MAX_FORM_INVOCATIONS and maxFormInvocations option overrides', async () => {
      expect(DEFAULT_PDF_MAX_FORM_INVOCATIONS).toBe(1_000)
      expect(resolveDefaultPdfMaxFormInvocations()).toBe(1_000)

      const pdf = buildNestedFormsPdf(3, 13)
      // 13 + 169 + 2197 = 2379 invocations -> allowed when budget raised to 3000
      expect((await checkPdfExpansionBudget(pdf, TEN_MB, { maxFormInvocations: 3_000 })).ok).toBe(true)

      process.env.OM_ATTACHMENT_PDF_MAX_FORM_INVOCATIONS = '3000'
      expect(resolveDefaultPdfMaxFormInvocations()).toBe(3_000)
      expect((await checkPdfExpansionBudget(pdf, TEN_MB)).ok).toBe(true)

      process.env.OM_ATTACHMENT_PDF_MAX_FORM_INVOCATIONS = '-5'
      expect(resolveDefaultPdfMaxFormInvocations()).toBe(1_000)

      const invalidRes = await checkPdfExpansionBudget(pdf, TEN_MB, { maxFormInvocations: 0 })
      expect(invalidRes.ok).toBe(false)
      if (!invalidRes.ok) expect(invalidRes.reason).toBe('invalid_budget')
    })

    it('blocks DoOperatorScanner evasion via intervening ops/null/batched names, long names, and inline images', async () => {
      const build3x13WithOps = (opLine: (name: string) => string, nameFactory: (level: number) => string = (l) => `F${l}`) => {
        const n1 = nameFactory(1)
        const n2 = nameFactory(2)
        const n3 = nameFactory(3)
        const fontDict = '/Font << /Helv << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> >>'
        const xobjs = `/${n1} 5 0 R /${n2} 6 0 R /${n3} 7 0 R`
        return buildRawPdf([
          { objNum: 1, body: Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1') },
          { objNum: 2, body: Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'latin1') },
          {
            objNum: 3,
            body: Buffer.from(
              `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << ${fontDict} /XObject << ${xobjs} >> >> >>`,
              'latin1',
            ),
          },
          { objNum: 4, body: makeStreamBody('', Buffer.from(opLine(n1), 'latin1')) },
          { objNum: 5, body: makeStreamBody('/Type /XObject /Subtype /Form /BBox [0 0 100 100]', Buffer.from(opLine(n2), 'latin1')) },
          { objNum: 6, body: makeStreamBody('/Type /XObject /Subtype /Form /BBox [0 0 100 100]', Buffer.from(opLine(n3), 'latin1')) },
          { objNum: 7, body: makeStreamBody('/Type /XObject /Subtype /Form /BBox [0 0 100 100]', Buffer.from('BT /Helv 12 Tf (x) Tj ET', 'latin1')) },
        ])
      }

      // C2a: intervening 0-arg ops, unknown ops, null, and batched names
      for (const variant of [
        (n: string) => `/${n} q Do Q\n`.repeat(13),
        (n: string) => `/${n} BOGUS Do\n`.repeat(13),
        (n: string) => `/${n} null Do\n`.repeat(13),
        (n: string) => `${`/${n} `.repeat(13)}${'Do '.repeat(13)}`,
        // C2c: inline image containing raw '(' before Do
        (n: string) => `BI /W 1 /H 1 /CS /G /BPC 8 ID ( EI\n${`q /${n} Do Q\n`.repeat(13)}`,
      ]) {
        const res = await checkPdfExpansionBudget(build3x13WithOps(variant), TEN_MB)
        expect(res.ok).toBe(false)
        if (!res.ok) expect(res.reason).toBe('too_many_form_invocations')
      }

      // C2b: >1024-byte XObject name
      const longNamePdf = build3x13WithOps(
        (n: string) => `q /${n} Do Q\n`.repeat(13),
        (level) => `F${level}_${'a'.repeat(1_050)}`,
      )
      const longRes = await checkPdfExpansionBudget(longNamePdf, TEN_MB)
      expect(longRes.ok).toBe(false)
      if (!longRes.ok) expect(longRes.reason).toBe('too_many_form_invocations')
    })

    it('blocks predictor-encoded content/Form streams, comment-shadowed headers, and shadowed indirect /Resources', async () => {
      // C3: PNG Predictor on Form XObject stream fails closed
      const predictorFormPayload = deflateSync(Buffer.from('q /F2 Do Q\n'.repeat(13), 'latin1'))
      const predictorPdf = buildRawPdf([
        { objNum: 1, body: Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1') },
        { objNum: 2, body: Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'latin1') },
        {
          objNum: 3,
          body: Buffer.from(
            '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /XObject << /F1 5 0 R >> >> >>',
            'latin1',
          ),
        },
        { objNum: 4, body: makeStreamBody('', Buffer.from('/F1 Do', 'latin1')) },
        {
          objNum: 5,
          body: Buffer.concat([
            Buffer.from(
              `<< /Type /XObject /Subtype /Form /BBox [0 0 100 100] /Length ${predictorFormPayload.length} /Filter /FlateDecode /DecodeParms << /Predictor 11 /Columns 16 >> >>\nstream\n`,
              'latin1',
            ),
            predictorFormPayload,
            Buffer.from('\nendstream', 'latin1'),
          ]),
        },
      ])
      const predRes = await checkPdfExpansionBudget(predictorPdf, TEN_MB)
      expect(predRes.ok).toBe(false)
      if (!predRes.ok) expect(predRes.reason).toBe('too_many_form_invocations')

      // C4: Comment-shadowed `N G obj` header before Form XObject 5 0 obj
      const f1Body = 'q /F2 Do Q\n'.repeat(13)
      const f2Body = 'q /F3 Do Q\n'.repeat(13)
      const pageBody = 'q /F1 Do Q\n'.repeat(13)
      const commentShadowPdf = Buffer.from(
        [
          '%PDF-1.4',
          '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj',
          '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj',
          '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /XObject << /F1 5 0 R /F2 6 0 R /F3 7 0 R >> >> >>\nendobj',
          `4 0 obj\n<< /Length ${pageBody.length} >>\nstream\n${pageBody}\nendstream\nendobj`,
          '% 99 0 obj << /A (',
          `5 0 obj\n<< /Type /XObject /Subtype /Form /BBox [0 0 100 100] /Length ${f1Body.length} % )\n>>\nstream\n${f1Body}\nendstream\nendobj`,
          `6 0 obj\n<< /Type /XObject /Subtype /Form /BBox [0 0 100 100] /Length ${f2Body.length} >>\nstream\n${f2Body}\nendstream\nendobj`,
          '7 0 obj\n<< /Type /XObject /Subtype /Form /BBox [0 0 100 100] /Length 12 >>\nstream\nBT (x) Tj ET\nendstream\nendobj',
          'trailer\n<< /Root 1 0 R >>\n%%EOF\n',
        ].join('\n'),
        'latin1',
      )
      const commentShadowRes = await checkPdfExpansionBudget(commentShadowPdf, TEN_MB)
      expect(commentShadowRes.ok).toBe(false)
      if (!commentShadowRes.ok) expect(commentShadowRes.reason).toBe('too_many_form_invocations')

      // H2: Shadowed indirect `/Resources 8 0 R` (dead `<< >>` + active `null`) still inherits caller resources
      const shadowedResPdf = Buffer.from(
        [
          '%PDF-1.4',
          '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj',
          '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj',
          '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /XObject << /F1 5 0 R /F2 6 0 R /F3 7 0 R >> >> >>\nendobj',
          `4 0 obj\n<< /Length ${pageBody.length} >>\nstream\n${pageBody}\nendstream\nendobj`,
          `5 0 obj\n<< /Type /XObject /Subtype /Form /BBox [0 0 100 100] /Resources 8 0 R /Length ${f1Body.length} >>\nstream\n${f1Body}\nendstream\nendobj`,
          `6 0 obj\n<< /Type /XObject /Subtype /Form /BBox [0 0 100 100] /Length ${f2Body.length} >>\nstream\n${f2Body}\nendstream\nendobj`,
          '7 0 obj\n<< /Type /XObject /Subtype /Form /BBox [0 0 100 100] /Length 12 >>\nstream\nBT (x) Tj ET\nendstream\nendobj',
          '8 0 obj\n<< >>\nendobj',
          '8 0 obj\nnull\nendobj',
          'trailer\n<< /Root 1 0 R >>\n%%EOF\n',
        ].join('\n'),
        'latin1',
      )
      const shadowedRes = await checkPdfExpansionBudget(shadowedResPdf, TEN_MB)
      expect(shadowedRes.ok).toBe(false)
      if (!shadowedRes.ok) expect(shadowedRes.reason).toBe('too_many_form_invocations')
    })

    it('blocks ExtGState SMask /G, tiling /Pattern, mid-token /Contents splits, hex-escaped /Root, and malformed hex names', async () => {
      // H1: ExtGState /SMask /G invoking a 3x13 nested form bomb
      const smaskPdf = buildRawPdf([
        { objNum: 1, body: Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1') },
        { objNum: 2, body: Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'latin1') },
        {
          objNum: 3,
          body: Buffer.from(
            '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /ExtGState << /GS1 << /SMask << /S /Alpha /G 8 0 R >> >> >> /XObject << /F1 5 0 R /F2 6 0 R /F3 7 0 R >> >> >>',
            'latin1',
          ),
        },
        { objNum: 4, body: makeStreamBody('', Buffer.from('/GS1 gs', 'latin1')) },
        { objNum: 5, body: makeStreamBody('/Type /XObject /Subtype /Form /BBox [0 0 10 10]', Buffer.from('q /F2 Do Q\n'.repeat(13), 'latin1')) },
        { objNum: 6, body: makeStreamBody('/Type /XObject /Subtype /Form /BBox [0 0 10 10]', Buffer.from('q /F3 Do Q\n'.repeat(13), 'latin1')) },
        { objNum: 7, body: makeStreamBody('/Type /XObject /Subtype /Form /BBox [0 0 10 10]', Buffer.from('BT (x) Tj ET', 'latin1')) },
        // Note: /G stream omits /Subtype /Form just like pdfjs handleSMask permits
        { objNum: 8, body: makeStreamBody('/BBox [0 0 10 10]', Buffer.from('q /F1 Do Q\n'.repeat(13), 'latin1')) },
      ])
      const smaskRes = await checkPdfExpansionBudget(smaskPdf, TEN_MB)
      expect(smaskRes.ok).toBe(false)
      if (!smaskRes.ok) expect(smaskRes.reason).toBe('too_many_form_invocations')

      // H1: Tiling Pattern (/PatternType 1) invoking nested forms
      const patternPdf = buildRawPdf([
        { objNum: 1, body: Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1') },
        { objNum: 2, body: Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'latin1') },
        {
          objNum: 3,
          body: Buffer.from(
            '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Pattern << /P1 8 0 R >> /XObject << /F1 5 0 R /F2 6 0 R /F3 7 0 R >> >> >>',
            'latin1',
          ),
        },
        { objNum: 4, body: makeStreamBody('', Buffer.from('/Pattern cs /P1 scn 0 0 10 10 re f', 'latin1')) },
        { objNum: 5, body: makeStreamBody('/Type /XObject /Subtype /Form /BBox [0 0 10 10]', Buffer.from('q /F2 Do Q\n'.repeat(13), 'latin1')) },
        { objNum: 6, body: makeStreamBody('/Type /XObject /Subtype /Form /BBox [0 0 10 10]', Buffer.from('q /F3 Do Q\n'.repeat(13), 'latin1')) },
        { objNum: 7, body: makeStreamBody('/Type /XObject /Subtype /Form /BBox [0 0 10 10]', Buffer.from('BT (x) Tj ET', 'latin1')) },
        {
          objNum: 8,
          body: makeStreamBody('/Type /Pattern /PatternType 1 /PaintType 1 /TilingType 1 /BBox [0 0 10 10] /XStep 10 /YStep 10', Buffer.from('q /F1 Do Q\n'.repeat(13), 'latin1')),
        },
      ])
      const patternRes = await checkPdfExpansionBudget(patternPdf, TEN_MB)
      expect(patternRes.ok).toBe(false)
      if (!patternRes.ok) expect(patternRes.reason).toBe('too_many_form_invocations')

      // H3: Mid-token split across `/Contents [4 0 R 8 0 R]` (`/F1 D` + `o`)
      const midSplitPdf = buildRawPdf([
        { objNum: 1, body: Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1') },
        { objNum: 2, body: Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'latin1') },
        {
          objNum: 3,
          body: Buffer.from(
            '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents [4 0 R 8 0 R] /Resources << /XObject << /F1 5 0 R /F2 6 0 R /F3 7 0 R >> >> >>',
            'latin1',
          ),
        },
        { objNum: 4, body: makeStreamBody('', Buffer.from('q /F1 D', 'latin1')) },
        { objNum: 5, body: makeStreamBody('/Type /XObject /Subtype /Form /BBox [0 0 10 10]', Buffer.from('/F2 Do '.repeat(40), 'latin1')) },
        { objNum: 6, body: makeStreamBody('/Type /XObject /Subtype /Form /BBox [0 0 10 10]', Buffer.from('/F3 Do '.repeat(40), 'latin1')) },
        { objNum: 7, body: makeStreamBody('/Type /XObject /Subtype /Form /BBox [0 0 10 10]', Buffer.from('BT (x) Tj ET', 'latin1')) },
        { objNum: 8, body: makeStreamBody('', Buffer.from('o Q', 'latin1')) },
      ])
      const midSplitRes = await checkPdfExpansionBudget(midSplitPdf, TEN_MB)
      expect(midSplitRes.ok).toBe(false)
      if (!midSplitRes.ok) expect(midSplitRes.reason).toBe('too_many_form_invocations')

      // H4: Hex-escaped `/R#6fot` in trailer with repeated `/Kids` (50 x 30 = 1,500 > 1,000)
      const repeatedKids = Array.from({ length: 50 }, () => '3 0 R').join(' ')
      const page30 = '/F1 Do\n'.repeat(30)
      const hexRootPdf = Buffer.from(
        [
          '%PDF-1.4',
          '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj',
          `2 0 obj\n<< /Type /Pages /Kids [${repeatedKids}] /Count 50 >>\nendobj`,
          '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /XObject << /F1 5 0 R >> >> >>\nendobj',
          `4 0 obj\n<< /Length ${page30.length} >>\nstream\n${page30}\nendstream\nendobj`,
          '5 0 obj\n<< /Type /XObject /Subtype /Form /BBox [0 0 10 10] /Length 12 >>\nstream\nBT (x) Tj ET\nendstream\nendobj',
          'trailer\n<< /R#6fot 1 0 R >>\n%%EOF\n',
        ].join('\n'),
        'latin1',
      )
      const hexRootRes = await checkPdfExpansionBudget(hexRootPdf, TEN_MB)
      expect(hexRootRes.ok).toBe(false)
      if (!hexRootRes.ok) expect(hexRootRes.reason).toBe('too_many_form_invocations')

      // M2: Malformed hex-escape `/#4#46` in `/XObject` paired with `/#234#2346 Do` in content
      const malformedHexPdf = buildRawPdf([
        { objNum: 1, body: Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1') },
        { objNum: 2, body: Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'latin1') },
        {
          objNum: 3,
          body: Buffer.from(
            '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /XObject << /#4#46 5 0 R /F2 6 0 R /F3 7 0 R >> >> >>',
            'latin1',
          ),
        },
        { objNum: 4, body: makeStreamBody('', Buffer.from('/#234#2346 Do '.repeat(13), 'latin1')) },
        { objNum: 5, body: makeStreamBody('/Type /XObject /Subtype /Form /BBox [0 0 10 10]', Buffer.from('/F2 Do '.repeat(13), 'latin1')) },
        { objNum: 6, body: makeStreamBody('/Type /XObject /Subtype /Form /BBox [0 0 10 10]', Buffer.from('/F3 Do '.repeat(13), 'latin1')) },
        { objNum: 7, body: makeStreamBody('/Type /XObject /Subtype /Form /BBox [0 0 10 10]', Buffer.from('BT (x) Tj ET', 'latin1')) },
      ])
      const malformedHexRes = await checkPdfExpansionBudget(malformedHexPdf, TEN_MB)
      expect(malformedHexRes.ok).toBe(false)
      if (!malformedHexRes.ok) expect(malformedHexRes.reason).toBe('too_many_form_invocations')

      // L2: Legitimate PDF with a Form XObject and deeply nested non-structural `/PieceInfo` stays ok: true
      const deepPieceInfo = '<< /K '.repeat(20) + '1' + ' >>'.repeat(20)
      const pieceInfoPdf = buildRawPdf([
        { objNum: 1, body: Buffer.from(`<< /Type /Catalog /Pages 2 0 R /PieceInfo ${deepPieceInfo} >>`, 'latin1') },
        { objNum: 2, body: Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'latin1') },
        {
          objNum: 3,
          body: Buffer.from(
            `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /PieceInfo ${deepPieceInfo} /Resources << /XObject << /F1 5 0 R >> >> >>`,
            'latin1',
          ),
        },
        { objNum: 4, body: makeStreamBody('', Buffer.from('/F1 Do', 'latin1')) },
        { objNum: 5, body: makeStreamBody('/Type /XObject /Subtype /Form /BBox [0 0 10 10]', Buffer.from('BT (ok) Tj ET', 'latin1')) },
      ])
      expect((await checkPdfExpansionBudget(pieceInfoPdf, TEN_MB)).ok).toBe(true)
    })

    it('allows benign tiling /Pattern and Type 3 font PDFs without false positives', async () => {
      // Single-page benign tiling Pattern
      const benignPatternPdf = buildRawPdf([
        { objNum: 1, body: Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1') },
        { objNum: 2, body: Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'latin1') },
        {
          objNum: 3,
          body: Buffer.from(
            '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Pattern << /P1 5 0 R >> >> >>',
            'latin1',
          ),
        },
        { objNum: 4, body: makeStreamBody('', Buffer.from('/Pattern cs /P1 scn 0 0 10 10 re f', 'latin1')) },
        {
          objNum: 5,
          body: makeStreamBody(
            '/Type /Pattern /PatternType 1 /PaintType 1 /TilingType 1 /BBox [0 0 10 10] /XStep 10 /YStep 10',
            Buffer.from('0 0 5 5 re f', 'latin1'),
          ),
        },
      ])
      expect((await checkPdfExpansionBudget(benignPatternPdf, TEN_MB)).ok).toBe(true)

      // 50-page document sharing a /Resources dict with 25 unused/lightly-used patterns (50*25 = 1250 if unused were charged)
      const sharedPatternsEntries = Array.from({ length: 25 }, (_, i) => `/P${i + 1} ${10 + i} 0 R`).join(' ')
      const pageObjs: Array<{ objNum: number; body: Buffer }> = [
        { objNum: 1, body: Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1') },
        {
          objNum: 2,
          body: Buffer.from(
            `<< /Type /Pages /Kids [${Array.from({ length: 50 }, (_, i) => `${100 + i} 0 R`).join(' ')}] /Count 50 /Resources << /Pattern << ${sharedPatternsEntries} >> >> >>`,
            'latin1',
          ),
        },
        { objNum: 3, body: makeStreamBody('', Buffer.from('/Pattern cs /P1 scn 0 0 10 10 re f', 'latin1')) },
      ]
      for (let i = 0; i < 25; i++) {
        pageObjs.push({
          objNum: 10 + i,
          body: makeStreamBody(
            '/Type /Pattern /PatternType 1 /PaintType 1 /TilingType 1 /BBox [0 0 10 10] /XStep 10 /YStep 10',
            Buffer.from('0 0 5 5 re f', 'latin1'),
          ),
        })
      }
      for (let i = 0; i < 50; i++) {
        pageObjs.push({
          objNum: 100 + i,
          body: Buffer.from('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 3 0 R >>', 'latin1'),
        })
      }
      expect((await checkPdfExpansionBudget(buildRawPdf(pageObjs), TEN_MB)).ok).toBe(true)

      // Benign Type 3 font + ExtGState SMask + Form XObject
      const benignType3Pdf = buildRawPdf([
        { objNum: 1, body: Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1') },
        { objNum: 2, body: Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'latin1') },
        {
          objNum: 3,
          body: Buffer.from(
            '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /T3 5 0 R >> /ExtGState << /GS1 << /SMask << /S /Alpha /G 7 0 R >> >> >> /XObject << /F1 8 0 R >> >> >>',
            'latin1',
          ),
        },
        { objNum: 4, body: makeStreamBody('', Buffer.from('/GS1 gs BT /T3 12 Tf (A) Tj ET /F1 Do', 'latin1')) },
        {
          objNum: 5,
          body: Buffer.from(
            '<< /Type /Font /Subtype /Type3 /FontBBox [0 0 100 100] /FontMatrix [0.001 0 0 0.001 0 0] /CharProcs << /A 6 0 R >> /Encoding << /Type /Encoding /Differences [65 /A] >> >>',
            'latin1',
          ),
        },
        { objNum: 6, body: makeStreamBody('', Buffer.from('50 0 d0 0 0 10 10 re f', 'latin1')) },
        { objNum: 7, body: makeStreamBody('/BBox [0 0 10 10]', Buffer.from('0 0 10 10 re f', 'latin1')) },
        { objNum: 8, body: makeStreamBody('/Type /XObject /Subtype /Form /BBox [0 0 10 10]', Buffer.from('0 0 10 10 re f', 'latin1')) },
      ])
      expect((await checkPdfExpansionBudget(benignType3Pdf, TEN_MB)).ok).toBe(true)
    })

    it('blocks nonProcessedArgs stack shift (BMC), inline-image EI desync, mismatched nesting, deep resource dicts, AP non-Form, Type3 own Resources, and >2MB /Contents split', async () => {
      const make3x13BombObjects = (pageBody: string, extraPageEntries = '', extraResources = '') => {
        const f1Body = 'q /F2 Do Q\n'.repeat(13)
        const f2Body = 'q /F3 Do Q\n'.repeat(13)
        return buildRawPdf([
          { objNum: 1, body: Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1') },
          { objNum: 2, body: Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'latin1') },
          {
            objNum: 3,
            body: Buffer.from(
              `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R ${extraPageEntries} /Resources << ${extraResources} /XObject << /F1 5 0 R /F2 6 0 R /F3 7 0 R >> >> >>`,
              'latin1',
            ),
          },
          { objNum: 4, body: makeStreamBody('', Buffer.from(pageBody, 'latin1')) },
          { objNum: 5, body: makeStreamBody('/Type /XObject /Subtype /Form /BBox [0 0 10 10]', Buffer.from(f1Body, 'latin1')) },
          { objNum: 6, body: makeStreamBody('/Type /XObject /Subtype /Form /BBox [0 0 10 10]', Buffer.from(f2Body, 'latin1')) },
          { objNum: 7, body: makeStreamBody('/Type /XObject /Subtype /Form /BBox [0 0 10 10]', Buffer.from('BT (x) Tj ET', 'latin1')) },
        ])
      }

      // C2: excess args before 1-arg BMC shift /F1 (and /GS1) to nonProcessedArgs, popped by Do / gs
      const bmcShiftPdf = make3x13BombObjects('q /Dummy /F1 0 BMC Do EMC Q\n'.repeat(13))
      const bmcRes = await checkPdfExpansionBudget(bmcShiftPdf, TEN_MB)
      expect(bmcRes.ok).toBe(false)
      if (!bmcRes.ok) expect(bmcRes.reason).toBe('too_many_form_invocations')

      const bmcGsShiftPdf = buildRawPdf([
        { objNum: 1, body: Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1') },
        { objNum: 2, body: Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'latin1') },
        {
          objNum: 3,
          body: Buffer.from(
            '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /ExtGState << /GS1 << /SMask << /S /Alpha /G 8 0 R >> >> >> /XObject << /F1 5 0 R /F2 6 0 R /F3 7 0 R >> >> >>',
            'latin1',
          ),
        },
        { objNum: 4, body: makeStreamBody('', Buffer.from('/Dummy /GS1 0 BMC gs EMC', 'latin1')) },
        { objNum: 5, body: makeStreamBody('/Type /XObject /Subtype /Form /BBox [0 0 10 10]', Buffer.from('q /F2 Do Q\n'.repeat(13), 'latin1')) },
        { objNum: 6, body: makeStreamBody('/Type /XObject /Subtype /Form /BBox [0 0 10 10]', Buffer.from('q /F3 Do Q\n'.repeat(13), 'latin1')) },
        { objNum: 7, body: makeStreamBody('/Type /XObject /Subtype /Form /BBox [0 0 10 10]', Buffer.from('BT (x) Tj ET', 'latin1')) },
        { objNum: 8, body: makeStreamBody('/BBox [0 0 10 10]', Buffer.from('q /F1 Do Q\n'.repeat(13), 'latin1')) },
      ])
      const bmcGsRes = await checkPdfExpansionBudget(bmcGsShiftPdf, TEN_MB)
      expect(bmcGsRes.ok).toBe(false)
      if (!bmcGsRes.ok) expect(bmcGsRes.reason).toBe('too_many_form_invocations')

      // C3a: inline image with no whitespace before EI (`ID xEI\n`)
      const noWsEiPdf = make3x13BombObjects(`BI /W 1 /H 1 /CS /G /BPC 8 ID xEI\n${'q /F1 Do Q\n'.repeat(13)}`)
      const noWsEiRes = await checkPdfExpansionBudget(noWsEiPdf, TEN_MB)
      expect(noWsEiRes.ok).toBe(false)
      if (!noWsEiRes.ok) expect(noWsEiRes.reason).toBe('too_many_form_invocations')

      // C3b: inline image with fake EI + unclosed '(' before real EI (`ID EI (\x01 EI\n`)
      const fakeEiParenPdf = make3x13BombObjects(`BI /W 1 /H 1 /CS /G /BPC 8 ID EI (\x01 EI\n${'q /F1 Do Q\n'.repeat(13)}`)
      const fakeEiParenRes = await checkPdfExpansionBudget(fakeEiParenPdf, TEN_MB)
      expect(fakeEiParenRes.ok).toBe(false)
      if (!fakeEiParenRes.ok) expect(fakeEiParenRes.reason).toBe('too_many_form_invocations')

      // C4a: mismatched `[[...]]` + stray `]` under structural `/Type` inside `/Pad` before `/Resources`
      const deepBrackets = '['.repeat(18) + ']'.repeat(18)
      const mismatchedStructuralPdf = make3x13BombObjects(
        'q /F1 Do Q\n'.repeat(13),
        `/Pad << /Type ${deepBrackets} /B ] /C 1 >>`,
      )
      const mismatchStructuralRes = await checkPdfExpansionBudget(mismatchedStructuralPdf, TEN_MB)
      expect(mismatchStructuralRes.ok).toBe(false)
      if (!mismatchStructuralRes.ok) expect(mismatchStructuralRes.reason).toBe('too_many_indirect_references')

      // C4b: mismatched stray `]` inside non-structural deep `/Pad` must not pop outer dict in skipBalancedValueIterative
      const deepNonStructuralPad = `${'['.repeat(15)}<< /Foo [[[1]]] /B ] /C 1 >>${']'.repeat(15)}`
      const mismatchedNonStructuralPdf = make3x13BombObjects(
        'q /F1 Do Q\n'.repeat(13),
        `/Pad ${deepNonStructuralPad}`,
      )
      const mismatchNonStructuralRes = await checkPdfExpansionBudget(mismatchedNonStructuralPdf, TEN_MB)
      expect(mismatchNonStructuralRes.ok).toBe(false)
      if (!mismatchNonStructuralRes.ok) expect(mismatchNonStructuralRes.reason).toBe('too_many_form_invocations')

      // C5a: deep structural `/Type` inside user-keyed `/ExtGState /GS1` fails closed instead of dropping `/GS1`
      const deepGsPdf = buildRawPdf([
        { objNum: 1, body: Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1') },
        { objNum: 2, body: Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'latin1') },
        {
          objNum: 3,
          body: Buffer.from(
            `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /ExtGState << /GS1 << /Type ${deepBrackets} /SMask << /S /Alpha /G 8 0 R >> >> >> /XObject << /F1 5 0 R /F2 6 0 R /F3 7 0 R >> >> >>`,
            'latin1',
          ),
        },
        { objNum: 4, body: makeStreamBody('', Buffer.from('/GS1 gs', 'latin1')) },
        { objNum: 5, body: makeStreamBody('/Type /XObject /Subtype /Form /BBox [0 0 10 10]', Buffer.from('q /F2 Do Q\n'.repeat(13), 'latin1')) },
        { objNum: 6, body: makeStreamBody('/Type /XObject /Subtype /Form /BBox [0 0 10 10]', Buffer.from('q /F3 Do Q\n'.repeat(13), 'latin1')) },
        { objNum: 7, body: makeStreamBody('/Type /XObject /Subtype /Form /BBox [0 0 10 10]', Buffer.from('BT (x) Tj ET', 'latin1')) },
        { objNum: 8, body: makeStreamBody('/BBox [0 0 10 10]', Buffer.from('q /F1 Do Q\n'.repeat(13), 'latin1')) },
      ])
      const deepGsRes = await checkPdfExpansionBudget(deepGsPdf, TEN_MB)
      expect(deepGsRes.ok).toBe(false)
      if (!deepGsRes.ok) expect(deepGsRes.reason).toBe('too_many_indirect_references')

      // C5b: deep structural `/N` inside user-keyed `/Font /T3` fails closed instead of dropping `/T3`
      const deepFontPdf = buildRawPdf([
        { objNum: 1, body: Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1') },
        { objNum: 2, body: Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'latin1') },
        {
          objNum: 3,
          body: Buffer.from(
            `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /T3 << /Type /Font /Subtype /Type3 /N ${deepBrackets} /CharProcs << /A 8 0 R >> >> >> /XObject << /F1 5 0 R /F2 6 0 R /F3 7 0 R >> >> >>`,
            'latin1',
          ),
        },
        { objNum: 4, body: makeStreamBody('', Buffer.from('BT /T3 12 Tf (A) Tj ET', 'latin1')) },
        { objNum: 5, body: makeStreamBody('/Type /XObject /Subtype /Form /BBox [0 0 10 10]', Buffer.from('q /F2 Do Q\n'.repeat(13), 'latin1')) },
        { objNum: 6, body: makeStreamBody('/Type /XObject /Subtype /Form /BBox [0 0 10 10]', Buffer.from('q /F3 Do Q\n'.repeat(13), 'latin1')) },
        { objNum: 7, body: makeStreamBody('/Type /XObject /Subtype /Form /BBox [0 0 10 10]', Buffer.from('BT (x) Tj ET', 'latin1')) },
        { objNum: 8, body: makeStreamBody('', Buffer.from(`50 0 d0\n${'q /F1 Do Q\n'.repeat(13)}`, 'latin1')) },
      ])
      const deepFontRes = await checkPdfExpansionBudget(deepFontPdf, TEN_MB)
      expect(deepFontRes.ok).toBe(false)
      if (!deepFontRes.ok) expect(deepFontRes.reason).toBe('too_many_indirect_references')

      // H2: Annotation `/AP /N` stream omitting `/Subtype /Form` invoking 3x13 bomb
      const apNoSubtypePdf = buildRawPdf([
        { objNum: 1, body: Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1') },
        { objNum: 2, body: Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'latin1') },
        {
          objNum: 3,
          body: Buffer.from(
            '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Annots [8 0 R] /Resources << /XObject << /F1 5 0 R /F2 6 0 R /F3 7 0 R >> >> >>',
            'latin1',
          ),
        },
        { objNum: 5, body: makeStreamBody('/Type /XObject /Subtype /Form /BBox [0 0 10 10]', Buffer.from('q /F2 Do Q\n'.repeat(13), 'latin1')) },
        { objNum: 6, body: makeStreamBody('/Type /XObject /Subtype /Form /BBox [0 0 10 10]', Buffer.from('q /F3 Do Q\n'.repeat(13), 'latin1')) },
        { objNum: 7, body: makeStreamBody('/Type /XObject /Subtype /Form /BBox [0 0 10 10]', Buffer.from('BT (x) Tj ET', 'latin1')) },
        { objNum: 8, body: Buffer.from('<< /Type /Annot /Subtype /Stamp /Rect [0 0 10 10] /AP << /N 9 0 R >> >>', 'latin1') },
        { objNum: 9, body: makeStreamBody('/BBox [0 0 10 10]', Buffer.from('q /F1 Do Q\n'.repeat(13), 'latin1')) },
      ])
      const apRes = await checkPdfExpansionBudget(apNoSubtypePdf, TEN_MB)
      expect(apRes.ok).toBe(false)
      if (!apRes.ok) expect(apRes.reason).toBe('too_many_form_invocations')

      // H3: Type 3 font with its own `/Resources` invoking 3x13 nested Form XObjects
      const type3OwnResPdf = buildRawPdf([
        { objNum: 1, body: Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1') },
        { objNum: 2, body: Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'latin1') },
        {
          objNum: 3,
          body: Buffer.from(
            '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /T3 8 0 R >> >> >>',
            'latin1',
          ),
        },
        { objNum: 4, body: makeStreamBody('', Buffer.from('BT /T3 12 Tf (A) Tj ET', 'latin1')) },
        { objNum: 5, body: makeStreamBody('/Type /XObject /Subtype /Form /BBox [0 0 10 10]', Buffer.from('q /F2 Do Q\n'.repeat(13), 'latin1')) },
        { objNum: 6, body: makeStreamBody('/Type /XObject /Subtype /Form /BBox [0 0 10 10]', Buffer.from('q /F3 Do Q\n'.repeat(13), 'latin1')) },
        { objNum: 7, body: makeStreamBody('/Type /XObject /Subtype /Form /BBox [0 0 10 10]', Buffer.from('BT (x) Tj ET', 'latin1')) },
        {
          objNum: 8,
          body: Buffer.from(
            '<< /Type /Font /Subtype /Type3 /FontBBox [0 0 100 100] /FontMatrix [0.001 0 0 0.001 0 0] /Resources << /XObject << /F1 5 0 R /F2 6 0 R /F3 7 0 R >> >> /CharProcs << /A 9 0 R >> /Encoding << /Type /Encoding /Differences [65 /A] >> >>',
            'latin1',
          ),
        },
        { objNum: 9, body: makeStreamBody('', Buffer.from(`50 0 d0\n${'q /F1 Do Q\n'.repeat(13)}`, 'latin1')) },
      ])
      const type3OwnRes = await checkPdfExpansionBudget(type3OwnResPdf, TEN_MB)
      expect(type3OwnRes.ok).toBe(false)
      if (!type3OwnRes.ok) expect(type3OwnRes.reason).toBe('too_many_form_invocations')

      // H1: `/Contents [A B]` split-token bomb after >2 MB of padding streams
      const padPayload = Buffer.alloc(2_100, 0x20) // 2.1 KB whitespace
      const padObjects: Array<{ objNum: number; body: Buffer }> = [
        { objNum: 1, body: Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1') },
        { objNum: 2, body: Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'latin1') },
        {
          objNum: 3,
          body: Buffer.from(
            '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents [1050 0 R 1051 0 R] /Resources << /XObject << /F1 5 0 R /F2 6 0 R /F3 7 0 R >> >> >>',
            'latin1',
          ),
        },
        { objNum: 5, body: makeStreamBody('/Type /XObject /Subtype /Form /BBox [0 0 10 10]', Buffer.from('/F2 Do '.repeat(40), 'latin1')) },
        { objNum: 6, body: makeStreamBody('/Type /XObject /Subtype /Form /BBox [0 0 10 10]', Buffer.from('/F3 Do '.repeat(40), 'latin1')) },
        { objNum: 7, body: makeStreamBody('/Type /XObject /Subtype /Form /BBox [0 0 10 10]', Buffer.from('BT (x) Tj ET', 'latin1')) },
      ]
      for (let i = 0; i < 1_020; i++) {
        padObjects.push({ objNum: 10 + i, body: makeStreamBody('', padPayload) })
      }
      padObjects.push({ objNum: 1050, body: makeStreamBody('', Buffer.from('q /F1 D', 'latin1')) })
      padObjects.push({ objNum: 1051, body: makeStreamBody('', Buffer.from('o Q', 'latin1')) })
      const overCapSplitRes = await checkPdfExpansionBudget(buildRawPdf(padObjects), TEN_MB)
      expect(overCapSplitRes.ok).toBe(false)
      if (!overCapSplitRes.ok) expect(overCapSplitRes.reason).toBe('too_many_form_invocations')
    })

    it('blocks Round 3 B1/B2 lexer splits, non-ASCII prefixes, number-adjacent commands, and operand-stack desyncs', async () => {
      const makeBombWithPage = (pageBody: Buffer | string) => {
        const f1Body = 'q /F2 Do Q\n'.repeat(13)
        const f2Body = 'q /F3 Do Q\n'.repeat(13)
        return buildRawPdf([
          { objNum: 1, body: Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1') },
          { objNum: 2, body: Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'latin1') },
          {
            objNum: 3,
            body: Buffer.from(
              '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /XObject << /F1 5 0 R /F2 6 0 R /F3 7 0 R >> >> >>',
              'latin1',
            ),
          },
          { objNum: 4, body: makeStreamBody('', Buffer.isBuffer(pageBody) ? pageBody : Buffer.from(pageBody, 'latin1')) },
          { objNum: 5, body: makeStreamBody('/Type /XObject /Subtype /Form /BBox [0 0 10 10]', Buffer.from(f1Body, 'latin1')) },
          { objNum: 6, body: makeStreamBody('/Type /XObject /Subtype /Form /BBox [0 0 10 10]', Buffer.from(f2Body, 'latin1')) },
          { objNum: 7, body: makeStreamBody('/Type /XObject /Subtype /Form /BBox [0 0 10 10]', Buffer.from('BT (x) Tj ET', 'latin1')) },
        ])
      }

      const payloads: Array<[string, Buffer | string]> = [
        ['glued DoQ', 'q /F1 DoQ\n'.repeat(13)],
        ['glued Do0 Q', 'q /F1 Do0 Q\n'.repeat(13)],
        ['glued qDo', '/F1 qDo Q\n'.repeat(13)],
        ['number-adjacent 0Do', 'q /F1 0Do Q\n'.repeat(13)],
        ['non-ASCII prefix \\x80Do', Buffer.from('q /F1 \x80Do Q\n'.repeat(13), 'latin1')],
        ['indirect ref 1 0 R operand fold', 'q /F1 1 0 R w Do Q\n'.repeat(13)],
        ['non-standard --5 numeric literal', 'q /F1 --5 w Do Q\n'.repeat(13)],
        ['bare minus numeric literal', 'q /F1 - w Do Q\n'.repeat(13)],
        ['multi-dot 1.2.3 split into 2 numbers', 'q /F1 1.2.3 d Do Q\n'.repeat(13)],
      ]

      for (const [label, payload] of payloads) {
        const res = await checkPdfExpansionBudget(makeBombWithPage(payload), TEN_MB)
        expect({ label, ok: res.ok, reason: res.ok ? null : res.reason }).toEqual({
          label,
          ok: false,
          reason: 'too_many_form_invocations',
        })
      }
    })

    it('blocks Round 3 B3 filter-aware inline-image desyncs, >16 fake EIs, qBI, and operand carry across BI..EI', async () => {
      const makeBombWithStream = (pageBody: Buffer, compress = false) => {
        const f1Body = 'q /F2 Do Q\n'.repeat(13)
        const f2Body = 'q /F3 Do Q\n'.repeat(13)
        const streamPayload = compress ? deflateSync(pageBody) : pageBody
        const streamDict = compress ? '/Filter /FlateDecode' : ''
        return buildRawPdf([
          { objNum: 1, body: Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1') },
          { objNum: 2, body: Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'latin1') },
          {
            objNum: 3,
            body: Buffer.from(
              '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /XObject << /F1 5 0 R /F2 6 0 R /F3 7 0 R >> >> >>',
              'latin1',
            ),
          },
          { objNum: 4, body: makeStreamBody(streamDict, streamPayload) },
          { objNum: 5, body: makeStreamBody('/Type /XObject /Subtype /Form /BBox [0 0 10 10]', Buffer.from(f1Body, 'latin1')) },
          { objNum: 6, body: makeStreamBody('/Type /XObject /Subtype /Form /BBox [0 0 10 10]', Buffer.from(f2Body, 'latin1')) },
          { objNum: 7, body: makeStreamBody('/Type /XObject /Subtype /Form /BBox [0 0 10 10]', Buffer.from('BT (x) Tj ET', 'latin1')) },
        ])
      }

      const draws = 'q /F1 Do Q\n'.repeat(13)
      // Valid ASCII85Decode inline image containing `EI (` before `~> EI` (5 valid base-85 chars: E, I, (, !, !)
      const a85Body = Buffer.from(`BI /W 1 /H 1 /CS /G /BPC 8 /F /A85 ID EI (!!~> EI\n${draws}`, 'latin1')
      // Valid ASCIIHexDecode inline image containing `EI (` before `> EI` (valid hex + ignored whitespace/chars, or `00` + `>`)
      // Note: strict `decodeAsciiHexBounded` rejects non-hex chars inside AHx, so test valid hex `4549` AND `EI` inside valid A85/DCT
      const ahxBody = Buffer.from(`BI /W 1 /H 1 /CS /G /BPC 8 /F /AHx ID 00> EI\n${draws}`, 'latin1')
      // Valid minimal DCTDecode inline image (SOI + COM segment with `EI (` + SOF0 1x1 + EOI)
      const dctBytes = Buffer.concat([
        Buffer.from('BI /W 1 /H 1 /CS /G /BPC 8 /F /DCT ID ', 'latin1'),
        Buffer.from([0xff, 0xd8]), // SOI
        Buffer.from([0xff, 0xfe, 0x00, 0x08]), // COM length=8 (2 len + 6 payload)
        Buffer.from('EI (  ', 'latin1'),
        Buffer.from([0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x01, 0x00, 0x01, 0x01, 0x01, 0x11, 0x00]), // SOF0 1x1
        Buffer.from([0xff, 0xd9]), // EOI
        Buffer.from(` EI\n${draws}`, 'latin1'),
      ])
      // Uncompressed inline image with fake `EI(0123456789abcdef EI` + `% )`
      const uncompParenBody = Buffer.from(
        `BI /W 1 /H 1 /CS /G /BPC 8 ID EI(0123456789abcdef EI\n% )\n${draws}`,
        'latin1',
      )
      // >16 fake `EI ` markers before real `EI`
      const manyFakeEiBody = Buffer.from(
        `BI /W 1 /H 1 /CS /G /BPC 8 ID ${'EI \x01'.repeat(25)}${'EI badop '.repeat(25)}EI\n${draws}`,
        'latin1',
      )
      // Glued `qBI` inside FlateDecode stream with valid ASCII85 containing `EI (`
      const gluedQbiBody = Buffer.from(`qBI /W 1 /H 1 /CS /G /BPC 8 /F /A85 ID EI (!!~> EI\n${draws}Q`, 'latin1')
      // Operand `/F1` carried across inline image `q /F1 BI ... EI Do Q` (matches pdfjs-dist lookahead on `Q`)
      const carryAcrossBi = Buffer.from(`q /F1 BI /W 1 /H 1 /CS /G /BPC 8 ID x EI Do Q\n`.repeat(13), 'latin1')

      for (const [label, buf, compress] of [
        ['ASCII85Decode', a85Body, false],
        ['ASCII85Decode (Flate)', a85Body, true],
        ['ASCIIHexDecode', ahxBody, false],
        ['DCTDecode', dctBytes, false],
        ['Uncompressed EI( + % )', uncompParenBody, false],
        ['>16 fake EI markers', manyFakeEiBody, false],
        ['Glued qBI (Flate)', gluedQbiBody, true],
        ['Operand carried across BI..EI', carryAcrossBi, false],
      ] as Array<[string, Buffer, boolean]>) {
        const res = await checkPdfExpansionBudget(makeBombWithStream(buf, compress), TEN_MB)
        expect({ label, ok: res.ok, reason: res.ok ? null : res.reason }).toEqual({
          label,
          ok: false,
          reason: 'too_many_form_invocations',
        })
      }
    })

    it('blocks Round 3 B4 ObjStm deep non-structural dicts, dict-value >>, array {/}/>>, and signed/decimal refs', async () => {
      const f1Body = 'q /F2 Do Q\n'.repeat(13)
      const f2Body = 'q /F3 Do Q\n'.repeat(13)
      const draws = 'q /F1 Do Q\n'.repeat(13)
      const deepBrackets = '['.repeat(18) + ']'.repeat(18)

      // B4a: ObjStm containing Page dict with deeply nested non-structural /Metadata before /Resources
      const pageDictStr = `<< /Type /Page /Parent 2 0 R /Metadata ${deepBrackets} /Contents 4 0 R /Resources << /XObject << /F1 5 0 R /F2 6 0 R /F3 7 0 R >> >> >>`
      const objStmHeader = `3 0 `
      const objStmRaw = Buffer.from(objStmHeader + pageDictStr, 'latin1')
      const objStmNonStructPdf = buildRawPdf([
        { objNum: 1, body: Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1') },
        { objNum: 2, body: Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'latin1') },
        { objNum: 4, body: makeStreamBody('', Buffer.from(draws, 'latin1')) },
        { objNum: 5, body: makeStreamBody('/Type /XObject /Subtype /Form /BBox [0 0 10 10]', Buffer.from(f1Body, 'latin1')) },
        { objNum: 6, body: makeStreamBody('/Type /XObject /Subtype /Form /BBox [0 0 10 10]', Buffer.from(f2Body, 'latin1')) },
        { objNum: 7, body: makeStreamBody('/Type /XObject /Subtype /Form /BBox [0 0 10 10]', Buffer.from('BT (x) Tj ET', 'latin1')) },
        {
          objNum: 8,
          body: makeStreamBody(
            `/Type /ObjStm /N 1 /First ${objStmHeader.length} /Filter /FlateDecode`,
            deflateSync(objStmRaw),
          ),
        },
      ])
      const objStmRes = await checkPdfExpansionBudget(objStmNonStructPdf, TEN_MB)
      expect(objStmRes.ok).toBe(false)
      if (!objStmRes.ok) expect(objStmRes.reason).toBe('too_many_form_invocations')

      // B4a (fail-closed): ObjStm containing deeply nested structural /Resources fails closed
      const deepStructPageStr = `<< /Type /Page /Parent 2 0 R /Resources ${deepBrackets} /Contents 4 0 R >>`
      const objStmStructRaw = Buffer.from(`3 0 ${deepStructPageStr}`, 'latin1')
      const objStmStructPdf = buildRawPdf([
        { objNum: 1, body: Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1') },
        { objNum: 2, body: Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'latin1') },
        { objNum: 4, body: makeStreamBody('', Buffer.from(draws, 'latin1')) },
        { objNum: 5, body: makeStreamBody('/Type /XObject /Subtype /Form /BBox [0 0 10 10]', Buffer.from(f1Body, 'latin1')) },
        {
          objNum: 8,
          body: makeStreamBody('/Type /ObjStm /N 1 /First 4 /Filter /FlateDecode', deflateSync(objStmStructRaw)),
        },
      ])
      const objStmStructRes = await checkPdfExpansionBudget(objStmStructPdf, TEN_MB)
      expect(objStmStructRes.ok).toBe(false)
      if (!objStmStructRes.ok) expect(objStmStructRes.reason).toBe('too_many_indirect_references')

      // B4b + B4c + B4d: stray `>>` in dict value inside deep skip, `{ } >>` inside array, and `+5 0 R` / `6.0 0 R` / `7 0R`
      const rawMixed = Buffer.from(
        [
          '%PDF-1.4',
          '1 0 obj << /Type /Catalog /Pages +2 0 R >> endobj',
          '2.0 0.0 obj << /Type /Pages /Kids [ { } >> 3.0 0R ] /Count 1 >> endobj',
          `3 0 obj << /Type /Page /Parent 2 0 R /Pad << /Stray >> /Deep ${deepBrackets} >> /Contents [ > 4 0 R ] /Resources << /XObject << /F1 +5 0 R /F2 6.0 0 R /F3 7 0R >> >> >> endobj`,
          `4 0 obj << /Length ${draws.length} >>\nstream\n${draws}\nendstream endobj`,
          `5 0obj << /Type /XObject /Subtype /Form /BBox [0 0 10 10] /Length ${f1Body.length} >>\nstream\n${f1Body}\nendstream endobj`,
          `6.0 0 obj << /Type /XObject /Subtype /Form /BBox [0 0 10 10] /Length ${f2Body.length} >>\nstream\n${f2Body}\nendstream endobj`,
          `+7 0 obj << /Type /XObject /Subtype /Form /BBox [0 0 10 10] /Length 13 >>\nstream\nBT (x) Tj ET\nendstream endobj`,
          'trailer << /Root 1 0 R >>\n%%EOF\n',
        ].join('\n'),
        'latin1',
      )
      const mixedRes = await checkPdfExpansionBudget(rawMixed, TEN_MB)
      expect(mixedRes.ok).toBe(false)
      if (!mixedRes.ok) expect(mixedRes.reason).toBe('too_many_form_invocations')
    })

    it('blocks Round 3 B5 multi-stream /Contents split across >32 KB stream and intervening whitespace/empty streams', async () => {
      const f1Body = 'q /F2 Do Q\n'.repeat(13)
      const f2Body = 'q /F3 Do Q\n'.repeat(13)
      const largePrefix = Buffer.from(`${' '.repeat(40_000)}q /F1`, 'latin1')
      const largeWs = Buffer.from(' '.repeat(40_000), 'latin1')
      const pdf = buildRawPdf([
        { objNum: 1, body: Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1') },
        { objNum: 2, body: Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'latin1') },
        {
          objNum: 3,
          body: Buffer.from(
            '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents [10 0 R 11 0 R 12 0 R 13 0 R 14 0 R] /Resources << /XObject << /F1 5 0 R /F2 6 0 R /F3 7 0 R >> >> >>',
            'latin1',
          ),
        },
        { objNum: 5, body: makeStreamBody('/Type /XObject /Subtype /Form /BBox [0 0 10 10]', Buffer.from('/F2 Do '.repeat(40), 'latin1')) },
        { objNum: 6, body: makeStreamBody('/Type /XObject /Subtype /Form /BBox [0 0 10 10]', Buffer.from('/F3 Do '.repeat(40), 'latin1')) },
        { objNum: 7, body: makeStreamBody('/Type /XObject /Subtype /Form /BBox [0 0 10 10]', Buffer.from('BT (x) Tj ET', 'latin1')) },
        { objNum: 10, body: makeStreamBody('', largePrefix) },
        { objNum: 11, body: makeStreamBody('', Buffer.from(' ', 'latin1')) },
        { objNum: 12, body: makeStreamBody('', Buffer.alloc(0)) },
        { objNum: 13, body: makeStreamBody('', largeWs) },
        { objNum: 14, body: makeStreamBody('', Buffer.from('Do Q', 'latin1')) },
      ])
      const res = await checkPdfExpansionBudget(pdf, TEN_MB)
      expect(res.ok).toBe(false)
      if (!res.ok) expect(res.reason).toBe('too_many_form_invocations')
    })

    it('blocks Round 3 B6 Type 3 font via ExtGState /Font, nested Type 3, shared glyph stream distinct Resources, and AcroForm/widget /DR', async () => {
      const f1Body = 'q /F2 Do Q\n'.repeat(13)
      const f2Body = 'q /F3 Do Q\n'.repeat(13)
      const draws = 'q /F1 Do Q\n'.repeat(13)
      const bombForms = [
        { objNum: 5, body: makeStreamBody('/Type /XObject /Subtype /Form /BBox [0 0 10 10]', Buffer.from(f1Body, 'latin1')) },
        { objNum: 6, body: makeStreamBody('/Type /XObject /Subtype /Form /BBox [0 0 10 10]', Buffer.from(f2Body, 'latin1')) },
        { objNum: 7, body: makeStreamBody('/Type /XObject /Subtype /Form /BBox [0 0 10 10]', Buffer.from('BT (x) Tj ET', 'latin1')) },
      ]

      // B6a: ExtGState /Font [fontRef 12] Type 3 font
      const gsFontPdf = buildRawPdf([
        { objNum: 1, body: Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1') },
        { objNum: 2, body: Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'latin1') },
        {
          objNum: 3,
          body: Buffer.from(
            '<< /Type /Page /Parent 2 0 R /Contents 4 0 R /Resources << /ExtGState << /G1 << /Font [8 0 R 12] >> >> /XObject << /F1 5 0 R /F2 6 0 R /F3 7 0 R >> >> >>',
            'latin1',
          ),
        },
        { objNum: 4, body: makeStreamBody('', Buffer.from('/G1 gs BT (A) Tj ET', 'latin1')) },
        ...bombForms,
        {
          objNum: 8,
          body: Buffer.from('<< /Type /Font /Subtype /Type3 /CharProcs << /A 9 0 R >> >>', 'latin1'),
        },
        { objNum: 9, body: makeStreamBody('', Buffer.from(`50 0 d0\n${draws}`, 'latin1')) },
      ])
      const gsFontRes = await checkPdfExpansionBudget(gsFontPdf, TEN_MB)
      expect(gsFontRes.ok).toBe(false)
      if (!gsFontRes.ok) expect(gsFontRes.reason).toBe('too_many_form_invocations')

      // B6b: Nested Type 3 font (T3A -> T3A's /Resources /Font /T3B -> 3x13 bomb)
      const nestedT3Pdf = buildRawPdf([
        { objNum: 1, body: Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1') },
        { objNum: 2, body: Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'latin1') },
        {
          objNum: 3,
          body: Buffer.from('<< /Type /Page /Parent 2 0 R /Contents 4 0 R /Resources << /Font << /T3A 8 0 R >> >> >>', 'latin1'),
        },
        { objNum: 4, body: makeStreamBody('', Buffer.from('BT /T3A 12 Tf (A) Tj ET', 'latin1')) },
        ...bombForms,
        {
          objNum: 8,
          body: Buffer.from(
            '<< /Type /Font /Subtype /Type3 /Resources << /Font << /T3B 10 0 R >> >> /CharProcs << /A 9 0 R >> >>',
            'latin1',
          ),
        },
        { objNum: 9, body: makeStreamBody('', Buffer.from('50 0 d0 BT /T3B 12 Tf (B) Tj ET', 'latin1')) },
        {
          objNum: 10,
          body: Buffer.from(
            '<< /Type /Font /Subtype /Type3 /Resources << /XObject << /F1 5 0 R /F2 6 0 R /F3 7 0 R >> >> /CharProcs << /B 11 0 R >> >>',
            'latin1',
          ),
        },
        { objNum: 11, body: makeStreamBody('', Buffer.from(`50 0 d0\n${draws}`, 'latin1')) },
      ])
      const nestedT3Res = await checkPdfExpansionBudget(nestedT3Pdf, TEN_MB)
      expect(nestedT3Res.ok).toBe(false)
      if (!nestedT3Res.ok) expect(nestedT3Res.reason).toBe('too_many_form_invocations')

      // B6b cycle: T3A -> T3A's /Resources /Font /T3A completes safely without stack overflow
      // (matches pdfjs-dist `seenRefs` cycle-breaker) while still rejecting a Type 3 glyph containing a Form cycle
      const cyclicT3Pdf = buildRawPdf([
        { objNum: 1, body: Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1') },
        { objNum: 2, body: Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'latin1') },
        {
          objNum: 3,
          body: Buffer.from('<< /Type /Page /Parent 2 0 R /Contents 4 0 R /Resources << /Font << /T3A 8 0 R >> >> >>', 'latin1'),
        },
        { objNum: 4, body: makeStreamBody('', Buffer.from('BT /T3A 12 Tf (A) Tj ET', 'latin1')) },
        {
          objNum: 8,
          body: Buffer.from('<< /Type /Font /Subtype /Type3 /Resources << /Font << /T3A 8 0 R >> >> /CharProcs << /A 9 0 R >> >>', 'latin1'),
        },
        { objNum: 9, body: makeStreamBody('', Buffer.from('50 0 d0 BT /T3A 12 Tf (A) Tj ET', 'latin1')) },
      ])
      expect((await checkPdfExpansionBudget(cyclicT3Pdf, TEN_MB)).ok).toBe(true)

      // B6c: Two Type 3 fonts sharing the same glyph stream (9 0 R) with distinct /Resources dicts
      const sharedGlyphPdf = buildRawPdf([
        { objNum: 1, body: Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1') },
        { objNum: 2, body: Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'latin1') },
        {
          objNum: 3,
          body: Buffer.from(
            '<< /Type /Page /Parent 2 0 R /Contents 4 0 R /Resources << /Font << /T3Empty 8 0 R /T3Bomb 10 0 R >> >> >>',
            'latin1',
          ),
        },
        { objNum: 4, body: makeStreamBody('', Buffer.from('BT /T3Bomb 12 Tf (A) Tj ET', 'latin1')) },
        ...bombForms,
        { objNum: 8, body: Buffer.from('<< /Type /Font /Subtype /Type3 /Resources << >> /CharProcs << /A 9 0 R >> >>', 'latin1') },
        { objNum: 9, body: makeStreamBody('', Buffer.from(`50 0 d0\n${draws}`, 'latin1')) },
        {
          objNum: 10,
          body: Buffer.from(
            '<< /Type /Font /Subtype /Type3 /Resources << /XObject << /F1 5 0 R /F2 6 0 R /F3 7 0 R >> >> /CharProcs << /A 9 0 R >> >>',
            'latin1',
          ),
        },
      ])
      const sharedGlyphRes = await checkPdfExpansionBudget(sharedGlyphPdf, TEN_MB)
      expect(sharedGlyphRes.ok).toBe(false)
      if (!sharedGlyphRes.ok) expect(sharedGlyphRes.reason).toBe('too_many_form_invocations')

      // B6d: /Catalog /AcroForm /DR Type 3 font bomb + widget /DR Type 3 font bomb
      const acroFormDrPdf = buildRawPdf([
        {
          objNum: 1,
          body: Buffer.from(
            '<< /Type /Catalog /Pages 2 0 R /AcroForm << /DR << /Font << /T3 8 0 R >> /XObject << /F1 5 0 R /F2 6 0 R /F3 7 0 R >> >> >> >>',
            'latin1',
          ),
        },
        { objNum: 2, body: Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'latin1') },
        { objNum: 3, body: Buffer.from('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>', 'latin1') },
        ...bombForms,
        { objNum: 8, body: Buffer.from('<< /Type /Font /Subtype /Type3 /CharProcs << /A 9 0 R >> >>', 'latin1') },
        { objNum: 9, body: makeStreamBody('', Buffer.from(`50 0 d0\n${draws}`, 'latin1')) },
      ])
      const acroDrRes = await checkPdfExpansionBudget(acroFormDrPdf, TEN_MB)
      expect(acroDrRes.ok).toBe(false)
      if (!acroDrRes.ok) expect(acroDrRes.reason).toBe('too_many_form_invocations')

      const widgetDrPdf = buildRawPdf([
        { objNum: 1, body: Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1') },
        { objNum: 2, body: Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'latin1') },
        { objNum: 3, body: Buffer.from('<< /Type /Page /Parent 2 0 R /Annots [10 0 R] >>', 'latin1') },
        ...bombForms,
        { objNum: 8, body: Buffer.from('<< /Type /Font /Subtype /Type3 /CharProcs << /A 9 0 R >> >>', 'latin1') },
        { objNum: 9, body: makeStreamBody('', Buffer.from(`50 0 d0\n${draws}`, 'latin1')) },
        {
          objNum: 10,
          body: Buffer.from(
            '<< /Type /Annot /Subtype /Widget /Rect [0 0 10 10] /DR << /Font << /T3 8 0 R >> /XObject << /F1 5 0 R /F2 6 0 R /F3 7 0 R >> >> >>',
            'latin1',
          ),
        },
      ])
      const widgetDrRes = await checkPdfExpansionBudget(widgetDrPdf, TEN_MB)
      expect(widgetDrRes.ok).toBe(false)
      if (!widgetDrRes.ok) expect(widgetDrRes.reason).toBe('too_many_form_invocations')
    })

    it('handles Round 3 M1 repeated /Contents and /Kids quickly, m1 incremental updates without false positives, and m2 hex-escaped /A#50', async () => {
      // M1: 500 repeated /Contents entries (2 KB each) + 500 repeated /Kids on benign page finishes fast
      const benignChunk = Buffer.from('BT (hello) Tj ET\n'.repeat(120), 'latin1') // ~2 KB
      const repeatedContents = Array.from({ length: 500 }, () => '4 0 R').join(' ')
      const repeatedKids = Array.from({ length: 500 }, () => '3 0 R').join(' ')
      const repeatedPdf = buildRawPdf([
        { objNum: 1, body: Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1') },
        { objNum: 2, body: Buffer.from(`<< /Type /Pages /Kids [${repeatedKids}] /Count 500 >>`, 'latin1') },
        {
          objNum: 3,
          body: Buffer.from(
            `<< /Type /Page /Parent 2 0 R /Contents [${repeatedContents}] /Resources << /XObject << /F1 5 0 R >> >> >>`,
            'latin1',
          ),
        },
        { objNum: 4, body: makeStreamBody('', benignChunk) },
        { objNum: 5, body: makeStreamBody('/Type /XObject /Subtype /Form /BBox [0 0 10 10]', Buffer.from('BT (x) Tj ET', 'latin1')) },
      ])
      const startMs = Date.now()
      const repeatedRes = await checkPdfExpansionBudget(repeatedPdf, TEN_MB)
      expect(repeatedRes.ok).toBe(true)
      expect(Date.now() - startMs).toBeLessThan(2_000)

      // m1: Incremental update with 2 revisions of a 600-form page stays allowed (max(600, 600) <= 1000)
      const draws600 = 'q /F1 Do Q\n'.repeat(600)
      const baseIncremental = buildRawPdf([
        { objNum: 1, body: Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1') },
        { objNum: 2, body: Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'latin1') },
        {
          objNum: 3,
          body: Buffer.from(
            '<< /Type /Page /Parent 2 0 R /Contents 4 0 R /Resources << /XObject << /F1 5 0 R >> >> >>',
            'latin1',
          ),
        },
        { objNum: 4, body: makeStreamBody('', Buffer.from(draws600, 'latin1')) },
        { objNum: 5, body: makeStreamBody('/Type /XObject /Subtype /Form /BBox [0 0 10 10]', Buffer.from('BT (ok) Tj ET', 'latin1')) },
      ])
      const updatedRevision = Buffer.from(
        '\n2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n'
          + '3 0 obj\n<< /Type /Page /Parent 2 0 R /Contents 4 0 R /Resources << /XObject << /F1 5 0 R >> >> >>\nendobj\n'
          + 'trailer\n<< /Size 6 /Root 1 0 R >>\n%%EOF\n',
        'latin1',
      )
      const incrementalRes = await checkPdfExpansionBudget(Buffer.concat([baseIncremental, updatedRevision]), TEN_MB)
      expect(incrementalRes.ok).toBe(true)

      // m2: Hex-escaped `/A#50` with 1,050 repeated annotation refs and zero `Do` ops must NOT be skipped by fast-exit
      const manyAnnots = Array.from({ length: 1_050 }, () => '8 0 R').join(' ')
      const hexApPdf = buildRawPdf([
        { objNum: 1, body: Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1') },
        { objNum: 2, body: Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'latin1') },
        { objNum: 3, body: Buffer.from(`<< /Type /Page /Parent 2 0 R /Annots [${manyAnnots}] >>`, 'latin1') },
        { objNum: 8, body: Buffer.from('<< /Type /Annot /Subtype /Stamp /A#50 << /N 9 0 R >> >>', 'latin1') },
        { objNum: 9, body: makeStreamBody('/BBox [0 0 10 10]', Buffer.from('0 0 1 1 re f', 'latin1')) },
      ])
      const hexApRes = await checkPdfExpansionBudget(hexApPdf, TEN_MB)
      expect(hexApRes.ok).toBe(false)
      if (!hexApRes.ok) expect(hexApRes.reason).toBe('too_many_form_invocations')
    })

    it('blocks Round 4 B1-B6 bypasses and fixes M1 CPU amplification and M2 Type 3 shared Resources false positive', async () => {
      const f1Body = 'q /F2 Do Q\n'.repeat(13)
      const f2Body = 'q /F3 Do Q\n'.repeat(13)
      const draws = 'q /F1 Do Q\n'.repeat(13)
      const makeBombWithPage = (pageBody: Buffer | string) =>
        buildRawPdf([
          { objNum: 1, body: Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1') },
          { objNum: 2, body: Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'latin1') },
          {
            objNum: 3,
            body: Buffer.from(
              '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /XObject << /F1 5 0 R /F2 6 0 R /F3 7 0 R >> >> >>',
              'latin1',
            ),
          },
          { objNum: 4, body: makeStreamBody('', Buffer.isBuffer(pageBody) ? pageBody : Buffer.from(pageBody, 'latin1')) },
          { objNum: 5, body: makeStreamBody('/Type /XObject /Subtype /Form /BBox [0 0 10 10]', Buffer.from(f1Body, 'latin1')) },
          { objNum: 6, body: makeStreamBody('/Type /XObject /Subtype /Form /BBox [0 0 10 10]', Buffer.from(f2Body, 'latin1')) },
          { objNum: 7, body: makeStreamBody('/Type /XObject /Subtype /Form /BBox [0 0 10 10]', Buffer.from('BT (x) Tj ET', 'latin1')) },
        ])

      // B1 + B2: container key-position `[` / `<<`, `EI(`, and `BI` inside `[ ... ]`
      for (const [label, body] of [
        ['B1 << [ >>', `<< [ >>\n${draws}`],
        ['B1 << << >>', `<< << >>\n${draws}`],
        ['B2 EI( off-by-one', `BI /W 1 /H 1 /CS /G /BPC 8 /F /A85 ID !!~> EI(\n${draws} )`],
        ['B2 [ BI A85 [ EI ]', `[ BI /W 1 /H 1 /CS /G /BPC 8 /F /A85 ID !!~> [ EI ] pop\n${draws}`],
        ['B2 [ BI default [ EI ]', `[ BI /W 1 /H 1 /CS /G /BPC 8 ID [ EI\n] q\n${draws}`],
      ] as Array<[string, string]>) {
        const res = await checkPdfExpansionBudget(makeBombWithPage(body), TEN_MB)
        expect({ label, ok: res.ok, reason: res.ok ? null : res.reason }).toEqual({
          label,
          ok: false,
          reason: 'too_many_form_invocations',
        })
      }

      // B3: `BI ... ID ... EI` inside Page object dictionary before `/Contents` and `/Resources`
      const biInPageDictPdf = buildRawPdf([
        { objNum: 1, body: Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1') },
        { objNum: 2, body: Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'latin1') },
        {
          objNum: 3,
          body: Buffer.from(
            '<< /Type /Page /Parent 2 0 R /Pad BI /W 1 /H 1 /CS /G /BPC 8 /F /A85 ID !!~> >> EI /Contents 4 0 R /Resources << /XObject << /F1 5 0 R /F2 6 0 R /F3 7 0 R >> >> >>',
            'latin1',
          ),
        },
        { objNum: 4, body: makeStreamBody('', Buffer.from(draws, 'latin1')) },
        { objNum: 5, body: makeStreamBody('/Type /XObject /Subtype /Form /BBox [0 0 10 10]', Buffer.from(f1Body, 'latin1')) },
        { objNum: 6, body: makeStreamBody('/Type /XObject /Subtype /Form /BBox [0 0 10 10]', Buffer.from(f2Body, 'latin1')) },
        { objNum: 7, body: makeStreamBody('/Type /XObject /Subtype /Form /BBox [0 0 10 10]', Buffer.from('BT (x) Tj ET', 'latin1')) },
      ])
      const b3Res = await checkPdfExpansionBudget(biInPageDictPdf, TEN_MB)
      expect(b3Res.ok).toBe(false)
      if (!b3Res.ok) expect(b3Res.reason).toBe('unresolved_filter')

      // B4: `3+0 obj`, `3.0.0 obj`, and `5+0 obj /FlateDecode` indirect filter header
      for (const header of ['3+0 obj', '3.0.0 obj']) {
        const gluedHeaderPdf = Buffer.from(
          [
            '%PDF-1.4',
            '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
            '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj',
            `${header} << /Type /Page /Parent 2 0 R /Contents 4 0 R /Resources << /XObject << /F1 5 0 R /F2 6 0 R /F3 7 0 R >> >> >> endobj`,
            `4 0 obj << /Length ${draws.length} >>\nstream\n${draws}\nendstream endobj`,
            `5 0 obj << /Type /XObject /Subtype /Form /BBox [0 0 10 10] /Length ${f1Body.length} >>\nstream\n${f1Body}\nendstream endobj`,
            `6 0 obj << /Type /XObject /Subtype /Form /BBox [0 0 10 10] /Length ${f2Body.length} >>\nstream\n${f2Body}\nendstream endobj`,
            `7 0 obj << /Type /XObject /Subtype /Form /BBox [0 0 10 10] /Length 13 >>\nstream\nBT (x) Tj ET\nendstream endobj`,
            'trailer << /Root 1 0 R >>\n%%EOF\n',
          ].join('\n'),
          'latin1',
        )
        const res = await checkPdfExpansionBudget(gluedHeaderPdf, TEN_MB)
        expect(res.ok).toBe(false)
        if (!res.ok) expect(res.reason).toBe('too_many_form_invocations')
      }

      const flateBomb = deflateSync(Buffer.alloc(1024 * 1024, 0x41))
      const gluedFilterPdf = Buffer.concat([
        Buffer.from(
          `%PDF-1.4\n5 0 obj null endobj\n5+0 obj /FlateDecode endobj\n6 0 obj << /Filter 5 0 R /Length ${flateBomb.length} >>\nstream\n`,
          'latin1',
        ),
        flateBomb,
        Buffer.from('\nendstream endobj\n%%EOF\n', 'latin1'),
      ])
      expect((await checkPdfExpansionBudget(gluedFilterPdf, 512 * 1024)).ok).toBe(false)

      // B5a: trailing comment `%` crossing into Flate >32 KB stream starting with `(` + 300 spaces + `\n` + draws
      const commentLargeStream = deflateSync(
        Buffer.from(`(${' '.repeat(300)}\n${draws})${' '.repeat(34_000)}`, 'latin1'),
      )
      const b5aPdf = buildRawPdf([
        { objNum: 1, body: Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1') },
        { objNum: 2, body: Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'latin1') },
        {
          objNum: 3,
          body: Buffer.from(
            '<< /Type /Page /Parent 2 0 R /Contents [4 0 R 8 0 R] /Resources << /XObject << /F1 5 0 R /F2 6 0 R /F3 7 0 R >> >> >>',
            'latin1',
          ),
        },
        { objNum: 4, body: makeStreamBody('', Buffer.from('%', 'latin1')) },
        { objNum: 5, body: makeStreamBody('/Type /XObject /Subtype /Form /BBox [0 0 10 10]', Buffer.from(f1Body, 'latin1')) },
        { objNum: 6, body: makeStreamBody('/Type /XObject /Subtype /Form /BBox [0 0 10 10]', Buffer.from(f2Body, 'latin1')) },
        { objNum: 7, body: makeStreamBody('/Type /XObject /Subtype /Form /BBox [0 0 10 10]', Buffer.from('BT (x) Tj ET', 'latin1')) },
        { objNum: 8, body: makeStreamBody('/Filter /FlateDecode', commentLargeStream) },
      ])
      const b5aRes = await checkPdfExpansionBudget(b5aPdf, TEN_MB)
      expect(b5aRes.ok).toBe(false)
      if (!b5aRes.ok) expect(b5aRes.reason).toBe('too_many_form_invocations')

      // B5b: 3 Flate smallBuf streams > 64 KB total with unclosed `BI ... ID ` crossing into `( EI\n` + draws
      const s1 = deflateSync(Buffer.from(`${' '.repeat(30_000)}BI /W 1 /H 1 /CS /G /BPC 8 ID `, 'latin1'))
      const s2 = deflateSync(Buffer.from(`( EI\n${draws}${' '.repeat(30_000)}`, 'latin1'))
      const s3 = deflateSync(Buffer.from(' '.repeat(10_000), 'latin1'))
      const b5bPdf = buildRawPdf([
        { objNum: 1, body: Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1') },
        { objNum: 2, body: Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'latin1') },
        {
          objNum: 3,
          body: Buffer.from(
            '<< /Type /Page /Parent 2 0 R /Contents [4 0 R 8 0 R 9 0 R] /Resources << /XObject << /F1 5 0 R /F2 6 0 R /F3 7 0 R >> >> >>',
            'latin1',
          ),
        },
        { objNum: 4, body: makeStreamBody('/Filter /FlateDecode', s1) },
        { objNum: 5, body: makeStreamBody('/Type /XObject /Subtype /Form /BBox [0 0 10 10]', Buffer.from(f1Body, 'latin1')) },
        { objNum: 6, body: makeStreamBody('/Type /XObject /Subtype /Form /BBox [0 0 10 10]', Buffer.from(f2Body, 'latin1')) },
        { objNum: 7, body: makeStreamBody('/Type /XObject /Subtype /Form /BBox [0 0 10 10]', Buffer.from('BT (x) Tj ET', 'latin1')) },
        { objNum: 8, body: makeStreamBody('/Filter /FlateDecode', s2) },
        { objNum: 9, body: makeStreamBody('/Filter /FlateDecode', s3) },
      ])
      const b5bRes = await checkPdfExpansionBudget(b5bPdf, TEN_MB)
      expect(b5bRes.ok).toBe(false)
      if (!b5bRes.ok) expect(b5bRes.reason).toBe('too_many_form_invocations')

      // B6: split `/G1 g` + `s` across `/Contents` with `/SMask /G` omitting `/Subtype /Form` (1,500 invocations)
      const gsPairs = Array.from({ length: 100 }, () => '4 0 R 5 0 R').join(' ')
      const gsKids = Array.from({ length: 15 }, () => '3 0 R').join(' ')
      const splitGsPdf = buildRawPdf([
        { objNum: 1, body: Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1') },
        { objNum: 2, body: Buffer.from(`<< /Type /Pages /Kids [${gsKids}] /Count 15 >>`, 'latin1') },
        {
          objNum: 3,
          body: Buffer.from(
            `<< /Type /Page /Parent 2 0 R /Contents [${gsPairs}] /Resources << /ExtGState << /G1 << /SMask << /S /Alpha /G 6 0 R >> >> >> >> >>`,
            'latin1',
          ),
        },
        { objNum: 4, body: makeStreamBody('', Buffer.from('/G1 g', 'latin1')) },
        { objNum: 5, body: makeStreamBody('', Buffer.from('s ', 'latin1')) },
        { objNum: 6, body: makeStreamBody('/BBox [0 0 10 10]', Buffer.from('0 0 1 1 re f', 'latin1')) },
      ])
      const b6Res = await checkPdfExpansionBudget(splitGsPdf, TEN_MB)
      expect(b6Res.ok).toBe(false)
      if (!b6Res.ok) expect(b6Res.reason).toBe('too_many_form_invocations')

      // M1: 1,500 non-periodic alternating 32 KB `/Contents` streams finish quickly (no CPU amplification)
      const streamA = Buffer.from(`${' '.repeat(31_000)}/A `, 'latin1')
      const streamB = Buffer.from(`${' '.repeat(31_000)}/B `, 'latin1')
      const nonPeriodicRefs = Array.from({ length: 1_500 }, (_, i) => ((i * 7 + (i >> 3)) % 2 === 0 ? '4 0 R' : '5 0 R')).join(' ')
      const m1BenignPdf = buildRawPdf([
        { objNum: 1, body: Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1') },
        { objNum: 2, body: Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'latin1') },
        {
          objNum: 3,
          body: Buffer.from(
            `<< /Type /Page /Parent 2 0 R /Contents [${nonPeriodicRefs}] /Resources << /XObject << /F1 6 0 R >> >> >>`,
            'latin1',
          ),
        },
        { objNum: 4, body: makeStreamBody('', streamA) },
        { objNum: 5, body: makeStreamBody('', streamB) },
        { objNum: 6, body: makeStreamBody('/Type /XObject /Subtype /Form /BBox [0 0 10 10]', Buffer.from('BT (x) Tj ET', 'latin1')) },
      ])
      const m1Start = Date.now()
      const m1Res = await checkPdfExpansionBudget(m1BenignPdf, TEN_MB)
      expect(m1Res.ok).toBe(true)
      expect(Date.now() - m1Start).toBeLessThan(500)

      // M2: Legitimate Type 3 font sharing the Page's `/Resources` object must NOT false-positive
      const sharedResType3Pdf = buildRawPdf([
        { objNum: 1, body: Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1') },
        { objNum: 2, body: Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'latin1') },
        { objNum: 3, body: Buffer.from('<< /Type /Page /Parent 2 0 R /Contents 4 0 R /Resources 10 0 R >>', 'latin1') },
        { objNum: 4, body: makeStreamBody('', Buffer.from('BT /T3 12 Tf (A) Tj ET', 'latin1')) },
        {
          objNum: 8,
          body: Buffer.from(
            '<< /Type /Font /Subtype /Type3 /FontBBox [0 0 100 100] /FontMatrix [0.001 0 0 0.001 0 0] /Resources 10 0 R /CharProcs << /A 9 0 R >> /Encoding << /Type /Encoding /Differences [65 /A] >> >>',
            'latin1',
          ),
        },
        { objNum: 9, body: makeStreamBody('', Buffer.from('50 0 d0 0 0 10 10 re f', 'latin1')) },
        { objNum: 10, body: Buffer.from('<< /Font << /T3 8 0 R >> >>', 'latin1') },
      ])
      expect((await checkPdfExpansionBudget(sharedResType3Pdf, TEN_MB)).ok).toBe(true)
    })

    it('blocks Round 5 B1-B6 bypasses and fixes M1 multi-glyph Type 3 false positives and M2 allSingleSmall CPU DoS', async () => {
      const f1Body = 'q /F2 Do Q\n'.repeat(13)
      const f2Body = 'q /F3 Do Q\n'.repeat(13)
      const draws = 'q /F1 Do Q\n'.repeat(13)
      const bombForms = [
        { objNum: 5, body: makeStreamBody('/Type /XObject /Subtype /Form /BBox [0 0 10 10]', Buffer.from(f1Body, 'latin1')) },
        { objNum: 6, body: makeStreamBody('/Type /XObject /Subtype /Form /BBox [0 0 10 10]', Buffer.from(f2Body, 'latin1')) },
        { objNum: 7, body: makeStreamBody('/Type /XObject /Subtype /Form /BBox [0 0 10 10]', Buffer.from('BT (x) Tj ET', 'latin1')) },
      ]

      // B1: `/Resources` declared on the Page `/Contents` stream dict itself
      const streamResPdf = buildRawPdf([
        { objNum: 1, body: Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1') },
        { objNum: 2, body: Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'latin1') },
        { objNum: 3, body: Buffer.from('<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>', 'latin1') },
        {
          objNum: 4,
          body: makeStreamBody('/Resources << /XObject << /F1 5 0 R /F2 6 0 R /F3 7 0 R >> >>', Buffer.from(draws, 'latin1')),
        },
        ...bombForms,
      ])
      const b1Res = await checkPdfExpansionBudget(streamResPdf, TEN_MB)
      expect(b1Res.ok).toBe(false)
      if (!b1Res.ok) expect(b1Res.reason).toBe('too_many_form_invocations')

      // B2: Page `/Resources << >>` must merge with ancestor `/Pages` `/Resources`
      const mergeAncestorResPdf = buildRawPdf([
        { objNum: 1, body: Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1') },
        {
          objNum: 2,
          body: Buffer.from(
            '<< /Type /Pages /Kids [3 0 R] /Count 1 /Resources << /XObject << /F1 5 0 R /F2 6 0 R /F3 7 0 R >> >> >>',
            'latin1',
          ),
        },
        { objNum: 3, body: Buffer.from('<< /Type /Page /Parent 2 0 R /Contents 4 0 R /Resources << >> >>', 'latin1') },
        { objNum: 4, body: makeStreamBody('', Buffer.from(draws, 'latin1')) },
        ...bombForms,
      ])
      const b2Res = await checkPdfExpansionBudget(mergeAncestorResPdf, TEN_MB)
      expect(b2Res.ok).toBe(false)
      if (!b2Res.ok) expect(b2Res.reason).toBe('too_many_form_invocations')

      // B3: Prefixed headers `-5 0 obj` and `95 0 obj` where `xref` points directly at `5`
      for (const prefix of ['-', '9']) {
        let raw = '%PDF-1.4\n'
        const offs: number[] = []
        const addObj = (n: number, body: string, leadPrefix = '') => {
          raw += leadPrefix
          offs[n] = raw.length
          raw += `${n} 0 obj\n${body}\nendobj\n`
        }
        addObj(1, '<< /Type /Catalog /Pages 2 0 R >>')
        addObj(2, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>')
        addObj(3, '<< /Type /Page /Parent 2 0 R /Contents 4 0 R /Resources << /XObject << /F1 5 0 R /F2 6 0 R /F3 7 0 R >> >> >>')
        addObj(4, `<< /Length ${draws.length} >>\nstream\n${draws}\nendstream`)
        addObj(5, `<< /Type /XObject /Subtype /Form /BBox [0 0 10 10] /Length ${f1Body.length} >>\nstream\n${f1Body}\nendstream`, prefix)
        addObj(6, `<< /Type /XObject /Subtype /Form /BBox [0 0 10 10] /Length ${f2Body.length} >>\nstream\n${f2Body}\nendstream`)
        addObj(7, '<< /Type /XObject /Subtype /Form /BBox [0 0 10 10] /Length 13 >>\nstream\nBT (x) Tj ET\nendstream')
        const xrefOff = raw.length
        raw += 'xref\n0 8\n0000000000 65535 f \n'
        for (let i = 1; i <= 7; i += 1) raw += `${String(offs[i]).padStart(10, '0')} 00000 n \n`
        raw += `trailer\n<< /Size 8 /Root 1 0 R >>\nstartxref\n${xrefOff}\n%%EOF\n`
        const res = await checkPdfExpansionBudget(Buffer.from(raw, 'latin1'), TEN_MB)
        expect(res.ok).toBe(false)
        if (!res.ok) expect(res.reason).toBe('too_many_form_invocations')
      }

      // B4: `BI` inside object dict with `EI q` decoy and `/F /AHx /Filter /FlateDecode` precedence both fail closed
      for (const pageDict of [
        '<< /Type /Page /Parent 2 0 R /Pad BI ID EI q /Resources << >> /Contents 8 0 R >> /Ignore (x) EI /Contents 4 0 R /Resources << /XObject << /F1 5 0 R /F2 6 0 R /F3 7 0 R >> >> >>',
        '<< /Type /Page /Parent 2 0 R /Pad BI /F /AHx /Filter /FlateDecode ID 41> EI /Contents 4 0 R /Resources << /XObject << /F1 5 0 R /F2 6 0 R /F3 7 0 R >> >> >> EI q /Contents 8 0 R >>',
      ]) {
        const pdf = buildRawPdf([
          { objNum: 1, body: Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1') },
          { objNum: 2, body: Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'latin1') },
          { objNum: 3, body: Buffer.from(pageDict, 'latin1') },
          { objNum: 4, body: makeStreamBody('', Buffer.from(draws, 'latin1')) },
          ...bombForms,
          { objNum: 8, body: makeStreamBody('', Buffer.from('', 'latin1')) },
        ])
        const res = await checkPdfExpansionBudget(pdf, TEN_MB)
        expect(res.ok).toBe(false)
        if (!res.ok) expect(res.reason).toBe('unresolved_filter')
      }

      // B5a: `lt_pending` (`<`) at end of >32 KB stream + `(> /F1 Do`
      const ltStream1 = deflateSync(Buffer.from(`${' '.repeat(35_000)}<`, 'latin1'))
      const ltStream2 = Buffer.from(`(> ${draws}`, 'latin1')
      const b5LtPdf = buildRawPdf([
        { objNum: 1, body: Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1') },
        { objNum: 2, body: Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'latin1') },
        {
          objNum: 3,
          body: Buffer.from(
            '<< /Type /Page /Parent 2 0 R /Contents [4 0 R 8 0 R] /Resources << /XObject << /F1 5 0 R /F2 6 0 R /F3 7 0 R >> >> >>',
            'latin1',
          ),
        },
        { objNum: 4, body: makeStreamBody('/Filter /FlateDecode', ltStream1) },
        ...bombForms,
        { objNum: 8, body: makeStreamBody('', ltStream2) },
      ])
      expect((await checkPdfExpansionBudget(b5LtPdf, TEN_MB)).ok).toBe(false)

      // B5b: `x` trailingPartialToken crossing into >32 KB stream starting with `BI ... ID <300sp> draws EI`
      const xBiStream2 = deflateSync(
        Buffer.from(`BI /W 1 /H 1 /CS /G /BPC 8 ID ${' '.repeat(300)}${draws} EI${' '.repeat(35_000)}`, 'latin1'),
      )
      const b5XbiPdf = buildRawPdf([
        { objNum: 1, body: Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1') },
        { objNum: 2, body: Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'latin1') },
        {
          objNum: 3,
          body: Buffer.from(
            '<< /Type /Page /Parent 2 0 R /Contents [4 0 R 8 0 R] /Resources << /XObject << /F1 5 0 R /F2 6 0 R /F3 7 0 R >> >> >>',
            'latin1',
          ),
        },
        { objNum: 4, body: makeStreamBody('', Buffer.from('x', 'latin1')) },
        ...bombForms,
        { objNum: 8, body: makeStreamBody('/Filter /FlateDecode', xBiStream2) },
      ])
      expect((await checkPdfExpansionBudget(b5XbiPdf, TEN_MB)).ok).toBe(false)

      // B5c: `/Pattern cs /P1` + `<300sp> scn` in >32 KB stream invoking Tiling Pattern bomb
      const scnLarge = deflateSync(Buffer.from(`${' '.repeat(35_000)} scn`, 'latin1'))
      const b5ScnPdf = buildRawPdf([
        { objNum: 1, body: Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1') },
        { objNum: 2, body: Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'latin1') },
        {
          objNum: 3,
          body: Buffer.from(
            '<< /Type /Page /Parent 2 0 R /Contents [4 0 R 8 0 R] /Resources << /Pattern << /P1 9 0 R >> /XObject << /F1 5 0 R /F2 6 0 R /F3 7 0 R >> >> >>',
            'latin1',
          ),
        },
        { objNum: 4, body: makeStreamBody('', Buffer.from('/Pattern cs /P1', 'latin1')) },
        ...bombForms,
        { objNum: 8, body: makeStreamBody('/Filter /FlateDecode', scnLarge) },
        {
          objNum: 9,
          body: makeStreamBody(
            '/Type /Pattern /PatternType 1 /PaintType 1 /TilingType 1 /BBox [0 0 10 10] /XStep 10 /YStep 10',
            Buffer.from(draws, 'latin1'),
          ),
        },
      ])
      const b5ScnRes = await checkPdfExpansionBudget(b5ScnPdf, TEN_MB)
      expect(b5ScnRes.ok).toBe(false)
      if (!b5ScnRes.ok) expect(b5ScnRes.reason).toBe('too_many_form_invocations')

      // B6: Widget `/DA` string executes Form XObject bomb via `/AcroForm /DR` with zero `/AP` streams
      const widgetDaPdf = buildRawPdf([
        {
          objNum: 1,
          body: Buffer.from(
            '<< /Type /Catalog /Pages 2 0 R /AcroForm << /NeedAppearances true /Fields [8 0 R] /DR << /XObject << /F1 5 0 R /F2 6 0 R /F3 7 0 R >> >> >> >>',
            'latin1',
          ),
        },
        { objNum: 2, body: Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'latin1') },
        { objNum: 3, body: Buffer.from('<< /Type /Page /Parent 2 0 R /Annots [8 0 R] >>', 'latin1') },
        ...bombForms,
        {
          objNum: 8,
          body: Buffer.from(
            `<< /Type /Annot /Subtype /Widget /FT /Tx /Rect [0 0 100 20] /V (hi) /DA (/Helv 12 Tf ${draws.replace(/\n/g, ' ')}) >>`,
            'latin1',
          ),
        },
      ])
      const b6DaRes = await checkPdfExpansionBudget(widgetDaPdf, TEN_MB)
      expect(b6DaRes.ok).toBe(false)
      if (!b6DaRes.ok) expect(b6DaRes.reason).toBe('too_many_form_invocations')

      // M1: Benign 65-empty-glyph and 50-glyph (1 harmless form/glyph) Type 3 fonts sharing Page `/Resources` must pass
      const charProcs65 = Array.from({ length: 65 }, (_, i) => `/G${i} ${20 + i} 0 R`).join(' ')
      const t3Objs65: Array<{ objNum: number; body: Buffer }> = [
        { objNum: 1, body: Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1') },
        { objNum: 2, body: Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'latin1') },
        { objNum: 3, body: Buffer.from('<< /Type /Page /Parent 2 0 R /Contents 4 0 R /Resources 10 0 R >>', 'latin1') },
        { objNum: 4, body: makeStreamBody('', Buffer.from('BT /T3 12 Tf (A) Tj ET', 'latin1')) },
        {
          objNum: 8,
          body: Buffer.from(`<< /Type /Font /Subtype /Type3 /Resources 10 0 R /CharProcs << ${charProcs65} >> >>`, 'latin1'),
        },
        { objNum: 10, body: Buffer.from('<< /Font << /T3 8 0 R >> >>', 'latin1') },
      ]
      for (let i = 0; i < 65; i += 1) {
        t3Objs65.push({ objNum: 20 + i, body: makeStreamBody('', Buffer.from('50 0 d0 0 0 10 10 re f', 'latin1')) })
      }
      expect((await checkPdfExpansionBudget(buildRawPdf(t3Objs65), TEN_MB)).ok).toBe(true)

      const charProcs50 = Array.from({ length: 50 }, (_, i) => `/G${i} ${20 + i} 0 R`).join(' ')
      const t3Objs50: Array<{ objNum: number; body: Buffer }> = [
        { objNum: 1, body: Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1') },
        { objNum: 2, body: Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'latin1') },
        { objNum: 3, body: Buffer.from('<< /Type /Page /Parent 2 0 R /Contents 4 0 R /Resources 10 0 R >>', 'latin1') },
        { objNum: 4, body: makeStreamBody('', Buffer.from('BT /T3 12 Tf (A) Tj ET', 'latin1')) },
        {
          objNum: 8,
          body: Buffer.from(`<< /Type /Font /Subtype /Type3 /Resources 10 0 R /CharProcs << ${charProcs50} >> >>`, 'latin1'),
        },
        { objNum: 9, body: makeStreamBody('/Type /XObject /Subtype /Form /BBox [0 0 10 10]', Buffer.from('0 0 5 5 re f', 'latin1')) },
        { objNum: 10, body: Buffer.from('<< /Font << /T3 8 0 R >> /XObject << /F1 9 0 R >> >>', 'latin1') },
      ]
      for (let i = 0; i < 50; i += 1) {
        t3Objs50.push({ objNum: 20 + i, body: makeStreamBody('', Buffer.from('50 0 d0 /F1 Do', 'latin1')) })
      }
      expect((await checkPdfExpansionBudget(buildRawPdf(t3Objs50), TEN_MB)).ok).toBe(true)

      // M2: 2,000 distinct Pages sharing `/Contents [4 0 R 5 0 R]` (64 KB total) finishes fast via memoization
      const chunk32k = Buffer.alloc(32_000, 0x20)
      const distinctPageObjs: Array<{ objNum: number; body: Buffer }> = [
        { objNum: 1, body: Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1') },
        {
          objNum: 2,
          body: Buffer.from(
            `<< /Type /Pages /Kids [${Array.from({ length: 2_000 }, (_, i) => `${10 + i} 0 R`).join(' ')}] /Count 2000 >>`,
            'latin1',
          ),
        },
        { objNum: 4, body: makeStreamBody('', chunk32k) },
        { objNum: 5, body: makeStreamBody('', chunk32k) },
        { objNum: 6, body: makeStreamBody('/Type /XObject /Subtype /Form /BBox [0 0 10 10]', Buffer.from('BT (x) Tj ET', 'latin1')) },
      ]
      for (let i = 0; i < 2_000; i += 1) {
        distinctPageObjs.push({
          objNum: 10 + i,
          body: Buffer.from('<< /Type /Page /Parent 2 0 R /Contents [4 0 R 5 0 R] /Resources << /XObject << /F1 6 0 R >> >> >>', 'latin1'),
        })
      }
      const m2Start = Date.now()
      const m2Res = await checkPdfExpansionBudget(buildRawPdf(distinctPageObjs), TEN_MB)
      expect(m2Res.ok).toBe(true)
      expect(Date.now() - m2Start).toBeLessThan(1_000)
    })

    it('closes Round 6 bypasses (Type 3 glyph /Resources shadow, widget /DA /AP resources, XRef offsets/predictors/free rows, falsy /F inline filter, Page Type3 + Contents /Resources, Phase 0a BI structural fail-closed, /F file-spec string, and memoized /DA decoding)', async () => {
      const draws = Array.from({ length: 12 }, () => '/F1 Do').join('\n')
      const f1Body = Array.from({ length: 12 }, () => '/F2 Do').join('\n')
      const f2Body = Array.from({ length: 12 }, () => '/F3 Do').join('\n')
      const bombForms: Array<{ objNum: number; body: Buffer }> = [
        {
          objNum: 5,
          body: makeStreamBody(
            '/Type /XObject /Subtype /Form /BBox [0 0 10 10] /Resources << /XObject << /F2 6 0 R >> >>',
            Buffer.from(f1Body, 'latin1'),
          ),
        },
        {
          objNum: 6,
          body: makeStreamBody(
            '/Type /XObject /Subtype /Form /BBox [0 0 10 10] /Resources << /XObject << /F3 7 0 R >> >>',
            Buffer.from(f2Body, 'latin1'),
          ),
        },
        {
          objNum: 7,
          body: makeStreamBody(
            '/Type /XObject /Subtype /Form /BBox [0 0 10 10]',
            Buffer.from('BT (x) Tj ET', 'latin1'),
          ),
        },
      ]

      // B1: Type 3 glyph stream with `/Resources << >>` must NOT shadow font `/Resources`
      const b1Pdf = buildRawPdf([
        { objNum: 1, body: Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1') },
        { objNum: 2, body: Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'latin1') },
        { objNum: 3, body: Buffer.from('<< /Type /Page /Parent 2 0 R /Contents 4 0 R /Resources << /Font << /T3 8 0 R >> >> >>', 'latin1') },
        { objNum: 4, body: makeStreamBody('', Buffer.from('BT /T3 12 Tf (A) Tj ET', 'latin1')) },
        ...bombForms,
        {
          objNum: 8,
          body: Buffer.from(
            '<< /Type /Font /Subtype /Type3 /FontBBox [0 0 10 10] /FontMatrix [0.001 0 0 0.001 0 0] /FirstChar 65 /LastChar 65 /Widths [500] /Encoding << /Type /Encoding /Differences [65 /A] >> /Resources << /XObject << /F1 5 0 R >> >> /CharProcs << /A 9 0 R >> >>',
            'latin1',
          ),
        },
        {
          objNum: 9,
          body: makeStreamBody('/Resources << >>', Buffer.from(`50 0 d0 ${draws.replace(/\n/g, ' ')}`, 'latin1')),
        },
      ])
      const b1Res = await checkPdfExpansionBudget(b1Pdf, TEN_MB)
      expect(b1Res.ok).toBe(false)
      if (!b1Res.ok) expect(b1Res.reason).toBe('too_many_form_invocations')

      // B2: Widget `/DA` invoking `/F1 Do` resolved from `/AP /N` stream `/Resources`
      const b2Pdf = buildRawPdf([
        {
          objNum: 1,
          body: Buffer.from('<< /Type /Catalog /Pages 2 0 R /AcroForm << /NeedAppearances true /Fields [8 0 R] >> >>', 'latin1'),
        },
        { objNum: 2, body: Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'latin1') },
        { objNum: 3, body: Buffer.from('<< /Type /Page /Parent 2 0 R /Annots [8 0 R] >>', 'latin1') },
        ...bombForms,
        {
          objNum: 8,
          body: Buffer.from(
            `<< /Type /Annot /Subtype /Widget /FT /Tx /Rect [0 0 100 20] /V (hi) /AP << /N 9 0 R >> /DA (/Helv 12 Tf ${draws.replace(/\n/g, ' ')}) >>`,
            'latin1',
          ),
        },
        {
          objNum: 9,
          body: makeStreamBody(
            '/Type /XObject /Subtype /Form /BBox [0 0 100 20] /Resources << /XObject << /F1 5 0 R >> >>',
            Buffer.from('', 'latin1'),
          ),
        },
      ])
      const b2Res = await checkPdfExpansionBudget(b2Pdf, TEN_MB)
      expect(b2Res.ok).toBe(false)
      if (!b2Res.ok) expect(b2Res.reason).toBe('too_many_form_invocations')

      // B3a: Leading junk bytes before `%PDF-1.7` + digit-prefixed `95 0 obj` pointed to by header-relative xref
      {
        const parts: Buffer[] = [Buffer.from('JUNK!%PDF-1.7\n', 'latin1')]
        const headerOffset = 5
        const offsets = new Map<number, number>()
        const pushObj = (num: number, body: Buffer, prefix = '') => {
          const curLen = parts.reduce((acc, p) => acc + p.length, 0)
          const prefixBuf = Buffer.from(prefix, 'latin1')
          offsets.set(num, curLen + prefixBuf.length - headerOffset)
          parts.push(Buffer.concat([prefixBuf, Buffer.from(`${num} 0 obj\n`, 'latin1'), body, Buffer.from('\nendobj\n', 'latin1')]))
        }
        pushObj(1, Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1'))
        pushObj(2, Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'latin1'))
        pushObj(3, Buffer.from('<< /Type /Page /Parent 2 0 R /Contents 4 0 R /Resources << /XObject << /F1 5 0 R >> >> >>', 'latin1'))
        pushObj(4, makeStreamBody('', Buffer.from(draws, 'latin1')))
        pushObj(5, bombForms[0].body, '9')
        pushObj(6, bombForms[1].body)
        pushObj(7, bombForms[2].body)
        const xrefOffset = parts.reduce((acc, p) => acc + p.length, 0) - headerOffset
        let xrefStr = 'xref\n0 8\n0000000000 65535 f \n'
        for (let i = 1; i <= 7; i += 1) {
          xrefStr += `${String(offsets.get(i)!).padStart(10, '0')} 00000 n \n`
        }
        xrefStr += `trailer\n<< /Size 8 /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`
        parts.push(Buffer.from(xrefStr, 'latin1'))
        const b3aRes = await checkPdfExpansionBudget(Buffer.concat(parts), TEN_MB)
        expect(b3aRes.ok).toBe(false)
        if (!b3aRes.ok) expect(b3aRes.reason).toBe('too_many_form_invocations')
      }

      // B3b: Non-integer decimal prefix `1.15 0 obj` (Phase 0b bare stream) + `/Type /XRef` stream
      {
        const parts: Buffer[] = [Buffer.from('%PDF-1.7\n', 'latin1')]
        const offsets = new Map<number, number>()
        const pushObj = (num: number, body: Buffer, prefix = '') => {
          const curLen = parts.reduce((acc, p) => acc + p.length, 0)
          const prefixBuf = Buffer.from(prefix, 'latin1')
          offsets.set(num, curLen + prefixBuf.length)
          parts.push(Buffer.concat([prefixBuf, Buffer.from(`${num} 0 obj\n`, 'latin1'), body, Buffer.from('\nendobj\n', 'latin1')]))
        }
        pushObj(1, Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1'))
        pushObj(2, Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'latin1'))
        pushObj(3, Buffer.from('<< /Type /Page /Parent 2 0 R /Contents 4 0 R /Resources << /XObject << /F1 5 0 R >> >> >>', 'latin1'))
        pushObj(4, makeStreamBody('', Buffer.from(draws, 'latin1')))
        pushObj(5, bombForms[0].body, '1.1')
        pushObj(6, bombForms[1].body)
        pushObj(7, bombForms[2].body)
        const xrefStreamPos = parts.reduce((acc, p) => acc + p.length, 0)
        offsets.set(8, xrefStreamPos)
        const rows = Buffer.alloc(9 * 6)
        rows.writeUInt8(0, 0)
        for (let i = 1; i <= 8; i += 1) {
          rows.writeUInt8(1, i * 6)
          rows.writeUInt32BE(offsets.get(i)!, i * 6 + 1)
          rows.writeUInt8(0, i * 6 + 5)
        }
        const compressedXref = deflateSync(rows)
        parts.push(
          Buffer.concat([
            Buffer.from(
              `8 0 obj\n<< /Type /XRef /Size 9 /W [1 4 1] /Root 1 0 R /Filter /FlateDecode /Length ${compressedXref.length} >>\nstream\n`,
              'latin1',
            ),
            compressedXref,
            Buffer.from(`\nendstream\nendobj\nstartxref\n${xrefStreamPos}\n%%EOF\n`, 'latin1'),
          ]),
        )
        const b3bRes = await checkPdfExpansionBudget(Buffer.concat(parts), TEN_MB)
        expect(b3bRes.ok).toBe(false)
        if (!b3bRes.ok) expect(b3bRes.reason).toBe('too_many_form_invocations')
      }

      // B3c: Traditional `xref%c\n` comment directly after `xref` + `95 0 obj`
      {
        const parts: Buffer[] = [Buffer.from('%PDF-1.7\n', 'latin1')]
        const offsets = new Map<number, number>()
        const pushObj = (num: number, body: Buffer, prefix = '') => {
          const curLen = parts.reduce((acc, p) => acc + p.length, 0)
          const prefixBuf = Buffer.from(prefix, 'latin1')
          offsets.set(num, curLen + prefixBuf.length)
          parts.push(Buffer.concat([prefixBuf, Buffer.from(`${num} 0 obj\n`, 'latin1'), body, Buffer.from('\nendobj\n', 'latin1')]))
        }
        pushObj(1, Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1'))
        pushObj(2, Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'latin1'))
        pushObj(3, Buffer.from('<< /Type /Page /Parent 2 0 R /Contents 4 0 R /Resources << /XObject << /F1 5 0 R >> >> >>', 'latin1'))
        pushObj(4, makeStreamBody('', Buffer.from(draws, 'latin1')))
        pushObj(5, bombForms[0].body, '9')
        pushObj(6, bombForms[1].body)
        pushObj(7, bombForms[2].body)
        const xrefOffset = parts.reduce((acc, p) => acc + p.length, 0)
        let xrefStr = 'xref%comment\n0 8\n0000000000 65535 f \n'
        for (let i = 1; i <= 7; i += 1) {
          xrefStr += `${String(offsets.get(i)!).padStart(10, '0')} 00000 n \n`
        }
        xrefStr += `trailer\n<< /Size 8 /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`
        parts.push(Buffer.from(xrefStr, 'latin1'))
        const b3cRes = await checkPdfExpansionBudget(Buffer.concat(parts), TEN_MB)
        expect(b3cRes.ok).toBe(false)
        if (!b3cRes.ok) expect(b3cRes.reason).toBe('too_many_form_invocations')
      }

      // B3d: `/Type /XRef` stream with `/Predictor 2` (TIFF predictor) + `95 0 obj`
      {
        const parts: Buffer[] = [Buffer.from('%PDF-1.7\n', 'latin1')]
        const offsets = new Map<number, number>()
        const pushObj = (num: number, body: Buffer, prefix = '') => {
          const curLen = parts.reduce((acc, p) => acc + p.length, 0)
          const prefixBuf = Buffer.from(prefix, 'latin1')
          offsets.set(num, curLen + prefixBuf.length)
          parts.push(Buffer.concat([prefixBuf, Buffer.from(`${num} 0 obj\n`, 'latin1'), body, Buffer.from('\nendobj\n', 'latin1')]))
        }
        pushObj(1, Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1'))
        pushObj(2, Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'latin1'))
        pushObj(3, Buffer.from('<< /Type /Page /Parent 2 0 R /Contents 4 0 R /Resources << /XObject << /F1 5 0 R >> >> >>', 'latin1'))
        pushObj(4, makeStreamBody('', Buffer.from(draws, 'latin1')))
        pushObj(5, bombForms[0].body, '9')
        pushObj(6, bombForms[1].body)
        pushObj(7, bombForms[2].body)
        const xrefStreamPos = parts.reduce((acc, p) => acc + p.length, 0)
        offsets.set(8, xrefStreamPos)
        const rawRows = Buffer.alloc(9 * 6)
        rawRows.writeUInt8(0, 0)
        for (let i = 1; i <= 8; i += 1) {
          rawRows.writeUInt8(1, i * 6)
          rawRows.writeUInt32BE(offsets.get(i)!, i * 6 + 1)
          rawRows.writeUInt8(0, i * 6 + 5)
        }
        // Encode TIFF Predictor 2 (horizontal differencing, Columns=6, Colors=1, BPC=8)
        const tiffEncoded = Buffer.alloc(rawRows.length)
        for (let row = 0; row < 9; row += 1) {
          const base = row * 6
          for (let col = 0; col < 6; col += 1) {
            const prev = col > 0 ? rawRows[base + col - 1] : 0
            tiffEncoded[base + col] = (rawRows[base + col] - prev) & 0xff
          }
        }
        const compressedXref = deflateSync(tiffEncoded)
        parts.push(
          Buffer.concat([
            Buffer.from(
              `8 0 obj\n<< /Type /XRef /Size 9 /W [1 4 1] /Root 1 0 R /Filter /FlateDecode /DecodeParms << /Predictor 2 /Columns 6 >> /Length ${compressedXref.length} >>\nstream\n`,
              'latin1',
            ),
            compressedXref,
            Buffer.from(`\nendstream\nendobj\nstartxref\n${xrefStreamPos}\n%%EOF\n`, 'latin1'),
          ]),
        )
        const b3dRes = await checkPdfExpansionBudget(Buffer.concat(parts), TEN_MB)
        expect(b3dRes.ok).toBe(false)
        if (!b3dRes.ok) expect(b3dRes.reason).toBe('too_many_form_invocations')
      }

      // B3e: `/Type /XRef` stream with 65,540 leading free rows before active entries + `95 0 obj`
      {
        const parts: Buffer[] = [Buffer.from('%PDF-1.7\n', 'latin1')]
        const offsets = new Map<number, number>()
        const pushObj = (num: number, body: Buffer, prefix = '') => {
          const curLen = parts.reduce((acc, p) => acc + p.length, 0)
          const prefixBuf = Buffer.from(prefix, 'latin1')
          offsets.set(num, curLen + prefixBuf.length)
          parts.push(Buffer.concat([prefixBuf, Buffer.from(`${num} 0 obj\n`, 'latin1'), body, Buffer.from('\nendobj\n', 'latin1')]))
        }
        pushObj(1, Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1'))
        pushObj(2, Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'latin1'))
        pushObj(3, Buffer.from('<< /Type /Page /Parent 2 0 R /Contents 4 0 R /Resources << /XObject << /F1 5 0 R >> >> >>', 'latin1'))
        pushObj(4, makeStreamBody('', Buffer.from(draws, 'latin1')))
        pushObj(5, bombForms[0].body, '9')
        pushObj(6, bombForms[1].body)
        pushObj(7, bombForms[2].body)
        const xrefStreamPos = parts.reduce((acc, p) => acc + p.length, 0)
        offsets.set(8, xrefStreamPos)
        const leadingFree = 65_540
        const totalRows = leadingFree + 8
        const rows = Buffer.alloc(totalRows * 6)
        // Rows 0..leadingFree-1 are already zeroed (type 0 = free)
        for (let i = 1; i <= 8; i += 1) {
          const rowIdx = leadingFree + i - 1
          rows.writeUInt8(1, rowIdx * 6)
          rows.writeUInt32BE(offsets.get(i)!, rowIdx * 6 + 1)
          rows.writeUInt8(0, rowIdx * 6 + 5)
        }
        // Uncompressed `/Type /XRef` stream so compression ratio does not short-circuit before XRef parsing
        parts.push(
          Buffer.concat([
            Buffer.from(
              `8 0 obj\n<< /Type /XRef /Size ${totalRows} /Index [100 ${leadingFree} 1 8] /W [1 4 1] /Root 1 0 R /Length ${rows.length} >>\nstream\n`,
              'latin1',
            ),
            rows,
            Buffer.from(`\nendstream\nendobj\nstartxref\n${xrefStreamPos}\n%%EOF\n`, 'latin1'),
          ]),
        )
        const b3eRes = await checkPdfExpansionBudget(Buffer.concat(parts), TEN_MB)
        expect(b3eRes.ok).toBe(false)
        if (!b3eRes.ok) expect(b3eRes.reason).toBe('too_many_form_invocations')
      }

      // B4: Inline image `/F null /Filter /ASCII85Decode` falls back to `/Filter` (does not suppress it)
      {
        const contentBytes = Buffer.concat([
          Buffer.from('q BI /W 1 /H 1 /CS /G /BPC 8 /F null /Filter /ASCII85Decode ID z~> EI %', 'latin1'),
          Buffer.from([0x80, 0x81, 0x0a]),
          Buffer.from(`${draws}\n% EI Q\n`, 'latin1'),
        ])
        const b4Pdf = buildRawPdf([
          { objNum: 1, body: Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1') },
          { objNum: 2, body: Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'latin1') },
          { objNum: 3, body: Buffer.from('<< /Type /Page /Parent 2 0 R /Contents 4 0 R /Resources << /XObject << /F1 5 0 R >> >> >>', 'latin1') },
          { objNum: 4, body: makeStreamBody('', contentBytes) },
          ...bombForms,
        ])
        const b4Res = await checkPdfExpansionBudget(b4Pdf, TEN_MB)
        expect(b4Res.ok).toBe(false)
        if (!b4Res.ok) expect(b4Res.reason).toBe('too_many_form_invocations')
      }

      // B5: Page `/Resources` Type 3 font + `/Contents` stream dict `/Resources` XObject bomb
      {
        const b5Pdf = buildRawPdf([
          { objNum: 1, body: Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1') },
          { objNum: 2, body: Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'latin1') },
          {
            objNum: 3,
            body: Buffer.from('<< /Type /Page /Parent 2 0 R /Contents 4 0 R /Resources << /Font << /T3 8 0 R >> >> >>', 'latin1'),
          },
          {
            objNum: 4,
            body: makeStreamBody('/Resources << /XObject << /F1 5 0 R >> >>', Buffer.from('BT /T3 12 Tf (A) Tj ET', 'latin1')),
          },
          ...bombForms,
          {
            objNum: 8,
            body: Buffer.from(
              '<< /Type /Font /Subtype /Type3 /FontBBox [0 0 10 10] /FontMatrix [0.001 0 0 0.001 0 0] /FirstChar 65 /LastChar 65 /Widths [500] /Encoding << /Type /Encoding /Differences [65 /A] >> /CharProcs << /A 9 0 R >> >>',
              'latin1',
            ),
          },
          { objNum: 9, body: makeStreamBody('', Buffer.from(`50 0 d0 ${draws.replace(/\n/g, ' ')}`, 'latin1')) },
        ])
        const b5Res = await checkPdfExpansionBudget(b5Pdf, TEN_MB)
        expect(b5Res.ok).toBe(false)
        if (!b5Res.ok) expect(b5Res.reason).toBe('too_many_form_invocations')
      }

      // B6: Wrapper stream embedding `10 0 obj << /Junk BI ... ID x EI /Filter /FlateDecode >> stream` fails closed
      {
        const innerBomb = deflateSync(Buffer.alloc(2 * 1024 * 1024, 0x41))
        const wrapperPayload = Buffer.concat([
          Buffer.from('10 0 obj << /Junk BI /W 1 /H 1 /CS /G /BPC 8 ID x EI /Filter /FlateDecode /Length ', 'latin1'),
          Buffer.from(`${innerBomb.length} >> stream\n`, 'latin1'),
          innerBomb,
          Buffer.from('\nendstream\nendobj\n', 'latin1'),
        ])
        const b6Pdf = buildRawPdf([
          { objNum: 1, body: Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1') },
          { objNum: 2, body: Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'latin1') },
          { objNum: 3, body: Buffer.from('<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>', 'latin1') },
          { objNum: 4, body: makeStreamBody('', wrapperPayload) },
        ])
        const b6Res = await checkPdfExpansionBudget(b6Pdf, TEN_MB)
        expect(b6Res.ok).toBe(false)
        if (!b6Res.ok) expect(b6Res.reason).toBe('unresolved_filter')
      }

      // M1: Valid PDF stream with ISO 32000-1 external file specification `/F (external.dat)` must NOT false-positive
      {
        const m1Pdf = buildRawPdf([
          { objNum: 1, body: Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1') },
          { objNum: 2, body: Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'latin1') },
          { objNum: 3, body: Buffer.from('<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>', 'latin1') },
          { objNum: 4, body: makeStreamBody('/F (external.dat)', Buffer.alloc(0)) },
        ])
        const m1Res = await checkPdfExpansionBudget(m1Pdf, TEN_MB)
        expect(m1Res.ok).toBe(true)
      }

      // M2: 5,000 repeated `/Annots [6 0 R ...]` with `/DA 7 0 R` pointing to `<200,000 spaces>` completes fast
      {
        const annotsList = Array.from({ length: 5_000 }, () => '6 0 R').join(' ')
        const m2DaPdf = buildRawPdf([
          { objNum: 1, body: Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1') },
          { objNum: 2, body: Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'latin1') },
          { objNum: 3, body: Buffer.from(`<< /Type /Page /Parent 2 0 R /Annots [${annotsList}] >>`, 'latin1') },
          { objNum: 6, body: Buffer.from('<< /Type /Annot /Subtype /Widget /FT /Tx /Rect [0 0 100 20] /DA 7 0 R >>', 'latin1') },
          { objNum: 7, body: Buffer.from(`<${' '.repeat(200_000)}>`, 'latin1') },
        ])
        const t0 = Date.now()
        const m2DaRes = await checkPdfExpansionBudget(m2DaPdf, TEN_MB)
        expect(m2DaRes.ok).toBe(true)
        expect(Date.now() - t0).toBeLessThan(1_000)
      }
    })

    it('closes Round 7 bypasses (depth-0/ObjStm/stream-less BI, regular /F+/Filter precedence, inline /F JS-truthiness, XRef/ObjStm Predictor reversal, decoy traditional xref cap, and memoized /DA scanning)', async () => {
      const draws = Array.from({ length: 12 }, () => '/F1 Do').join('\n')
      const f1Body = Array.from({ length: 12 }, () => '/F2 Do').join('\n')
      const f2Body = Array.from({ length: 12 }, () => '/F3 Do').join('\n')
      const bombForms: Array<{ objNum: number; body: Buffer }> = [
        {
          objNum: 5,
          body: makeStreamBody(
            '/Type /XObject /Subtype /Form /BBox [0 0 10 10] /Resources << /XObject << /F2 6 0 R >> >>',
            Buffer.from(f1Body, 'latin1'),
          ),
        },
        {
          objNum: 6,
          body: makeStreamBody(
            '/Type /XObject /Subtype /Form /BBox [0 0 10 10] /Resources << /XObject << /F3 7 0 R >> >>',
            Buffer.from(f2Body, 'latin1'),
          ),
        },
        {
          objNum: 7,
          body: makeStreamBody(
            '/Type /XObject /Subtype /Form /BBox [0 0 10 10]',
            Buffer.from('BT (x) Tj ET', 'latin1'),
          ),
        },
      ]

      // B1a: Top-level depth-0 `BI ... ID <3 MB Flate bomb> EI` object (no `stream` keyword)
      {
        const compressed3Mb = deflateSync(Buffer.alloc(3 * 1024 * 1024, 0x20))
        const biBody = Buffer.concat([
          Buffer.from('BI /W 1 /H 1 /CS /G /BPC 8 /F /Fl ID ', 'latin1'),
          compressed3Mb,
          Buffer.from(' EI', 'latin1'),
        ])
        const b1aPdf = buildRawPdf([
          { objNum: 1, body: Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1') },
          { objNum: 2, body: Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'latin1') },
          { objNum: 3, body: Buffer.from('<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>', 'latin1') },
          { objNum: 4, body: biBody },
        ])
        const res = await checkPdfExpansionBudget(b1aPdf, 1024 * 1024)
        expect(res.ok).toBe(false)
        if (!res.ok) expect(res.reason).toBe('unresolved_filter')
      }

      // B1b: Stream-less dict `/Contents BI ... EI` (no `stream` keyword anywhere in PDF)
      {
        const compressed3Mb = deflateSync(Buffer.alloc(3 * 1024 * 1024, 0x20))
        const pageBody = Buffer.concat([
          Buffer.from('<< /Type /Page /Parent 2 0 R /Contents BI /W 1 /H 1 /CS /G /BPC 8 /F /Fl ID ', 'latin1'),
          compressed3Mb,
          Buffer.from(' EI >>', 'latin1'),
        ])
        const b1bPdf = buildRawPdf([
          { objNum: 1, body: Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1') },
          { objNum: 2, body: Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'latin1') },
          { objNum: 3, body: pageBody },
        ])
        const res = await checkPdfExpansionBudget(b1bPdf, 1024 * 1024)
        expect(res.ok).toBe(false)
        if (!res.ok) expect(res.reason).toBe('unresolved_filter')
      }

      // B1c: `BI ... ID ... EI` inside `/Type /ObjStm`
      {
        const objStmPayload = Buffer.from(`4 0 BI /W 1 /H 1 /CS /G /BPC 8 ID ${draws} EI`, 'latin1')
        const compressedObjStm = deflateSync(objStmPayload)
        const b1cPdf = buildRawPdf([
          { objNum: 1, body: Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1') },
          { objNum: 2, body: Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'latin1') },
          { objNum: 3, body: Buffer.from('<< /Type /Page /Parent 2 0 R /Contents 4 0 R /Resources << /XObject << /F1 5 0 R >> >> >>', 'latin1') },
          ...bombForms,
          { objNum: 10, body: makeStreamBody('/Type /ObjStm /N 1 /First 4 /Filter /FlateDecode', compressedObjStm) },
        ])
        const res = await checkPdfExpansionBudget(b1cPdf, TEN_MB)
        expect(res.ok).toBe(false)
        if (!res.ok) expect(res.reason).toBe('invalid_compressed_stream')
      }

      // B2: Regular stream with non-filter `/F` + `/Filter /ASCIIHexDecode` fails closed
      for (const fClause of ['/F (external.dat)', '/F << /Type /Filespec /F (a) >>', '/F true', '/F null']) {
        const b2Pdf = buildRawPdf([
          { objNum: 1, body: Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1') },
          { objNum: 2, body: Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'latin1') },
          { objNum: 3, body: Buffer.from('<< /Type /Page /Parent 2 0 R /Contents 4 0 R /Resources << /XObject << /F1 5 0 R >> >> >>', 'latin1') },
          { objNum: 4, body: makeStreamBody(`${fClause} /Filter /ASCIIHexDecode`, Buffer.from(`> \n${draws}`, 'latin1')) },
          ...bombForms,
        ])
        const res = await checkPdfExpansionBudget(b2Pdf, TEN_MB)
        expect(res.ok).toBe(false)
        if (!res.ok) expect(res.reason).toBe('unresolved_filter')
      }

      // B3: Inline image JS-truthy `/F` (`(x)`, `[]`, `<< >>`, `true`, `9 0 R` -> `null`) suppresses `/Filter`
      for (const fClause of ['/F (x)', '/F []', '/F << >>', '/F true', '/F 9 0 R']) {
        const contentBytes = Buffer.concat([
          Buffer.from(`q BI /W 1 /H 1 /CS /G /BPC 8 ${fClause} /Filter /ASCII85Decode ID `, 'latin1'),
          Buffer.from([0x00]),
          Buffer.from(` EI\n${draws}\n% ~> EI Q\n`, 'latin1'),
        ])
        const b3Pdf = buildRawPdf([
          { objNum: 1, body: Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1') },
          { objNum: 2, body: Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'latin1') },
          { objNum: 3, body: Buffer.from('<< /Type /Page /Parent 2 0 R /Contents 4 0 R /Resources << /XObject << /F1 5 0 R >> >> >>', 'latin1') },
          { objNum: 4, body: makeStreamBody('', contentBytes) },
          ...bombForms,
          { objNum: 9, body: Buffer.from('null', 'latin1') },
        ])
        const res = await checkPdfExpansionBudget(b3Pdf, TEN_MB)
        expect(res.ok).toBe(false)
        if (!res.ok) expect(res.reason).toBe('too_many_form_invocations')
      }

      // B4a: `/Type /XRef` with `/Predictor 12 /Columns 3 /Colors 2` (PNG Sub with pixBytes=2) + `95 0 obj`
      {
        const parts: Buffer[] = [Buffer.from('%PDF-1.7\n', 'latin1')]
        const offsets = new Map<number, number>()
        const pushObj = (num: number, body: Buffer, prefix = '') => {
          const curLen = parts.reduce((acc, p) => acc + p.length, 0)
          const prefixBuf = Buffer.from(prefix, 'latin1')
          offsets.set(num, curLen + prefixBuf.length)
          parts.push(Buffer.concat([prefixBuf, Buffer.from(`${num} 0 obj\n`, 'latin1'), body, Buffer.from('\nendobj\n', 'latin1')]))
        }
        pushObj(1, Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1'))
        pushObj(2, Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'latin1'))
        pushObj(3, Buffer.from('<< /Type /Page /Parent 2 0 R /Contents 4 0 R /Resources << /XObject << /F1 5 0 R >> >> >>', 'latin1'))
        pushObj(4, makeStreamBody('', Buffer.from(draws, 'latin1')))
        pushObj(5, bombForms[0].body, '9')
        pushObj(6, bombForms[1].body)
        pushObj(7, bombForms[2].body)
        const xrefPos = parts.reduce((acc, p) => acc + p.length, 0)
        offsets.set(8, xrefPos)
        const rawRows = Buffer.alloc(9 * 6)
        for (let i = 1; i <= 8; i += 1) {
          rawRows.writeUInt8(1, i * 6)
          rawRows.writeUInt32BE(offsets.get(i)!, i * 6 + 1)
          rawRows.writeUInt8(0, i * 6 + 5)
        }
        // Encode PNG Sub (filterType=1) with rowBytes=6, pixBytes=Colors=2
        const encoded = Buffer.alloc(9 * 7)
        for (let row = 0; row < 9; row += 1) {
          encoded[row * 7] = 1
          for (let col = 0; col < 6; col += 1) {
            const left = col >= 2 ? rawRows[row * 6 + col - 2] : 0
            encoded[row * 7 + 1 + col] = (rawRows[row * 6 + col] - left) & 0xff
          }
        }
        const compressedXref = deflateSync(encoded)
        parts.push(
          Buffer.concat([
            Buffer.from(
              `8 0 obj\n<< /Type /XRef /Size 9 /W [1 4 1] /Root 1 0 R /Filter /FlateDecode /DecodeParms << /Predictor 12 /Columns 3 /Colors 2 >> /Length ${compressedXref.length} >>\nstream\n`,
              'latin1',
            ),
            compressedXref,
            Buffer.from(`\nendstream\nendobj\nstartxref\n${xrefPos}\n%%EOF\n`, 'latin1'),
          ]),
        )
        const res = await checkPdfExpansionBudget(Buffer.concat(parts), TEN_MB)
        expect(res.ok).toBe(false)
        if (!res.ok) expect(res.reason).toBe('too_many_form_invocations')
      }

      // B4b: `/Type /XRef` with `/Predictor 12` and omitted `/Columns` (defaults to 1 in pdfjs-dist)
      {
        const parts: Buffer[] = [Buffer.from('%PDF-1.7\n', 'latin1')]
        const offsets = new Map<number, number>()
        const pushObj = (num: number, body: Buffer, prefix = '') => {
          const curLen = parts.reduce((acc, p) => acc + p.length, 0)
          const prefixBuf = Buffer.from(prefix, 'latin1')
          offsets.set(num, curLen + prefixBuf.length)
          parts.push(Buffer.concat([prefixBuf, Buffer.from(`${num} 0 obj\n`, 'latin1'), body, Buffer.from('\nendobj\n', 'latin1')]))
        }
        pushObj(1, Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1'))
        pushObj(2, Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'latin1'))
        pushObj(3, Buffer.from('<< /Type /Page /Parent 2 0 R /Contents 4 0 R /Resources << /XObject << /F1 5 0 R >> >> >>', 'latin1'))
        pushObj(4, makeStreamBody('', Buffer.from(draws, 'latin1')))
        pushObj(5, bombForms[0].body, '9')
        pushObj(6, bombForms[1].body)
        pushObj(7, bombForms[2].body)
        const xrefPos = parts.reduce((acc, p) => acc + p.length, 0)
        offsets.set(8, xrefPos)
        const rawRows = Buffer.alloc(9 * 5)
        for (let i = 1; i <= 8; i += 1) {
          rawRows.writeUInt8(1, i * 5)
          const off = offsets.get(i)!
          rawRows[i * 5 + 1] = (off >>> 16) & 0xff
          rawRows[i * 5 + 2] = (off >>> 8) & 0xff
          rawRows[i * 5 + 3] = off & 0xff
          rawRows[i * 5 + 4] = 0
        }
        // Columns omitted -> Columns=1 -> stride=2 (filterType=0 + 1 data byte per row)
        const encoded = Buffer.alloc(rawRows.length * 2)
        for (let i = 0; i < rawRows.length; i += 1) {
          encoded[i * 2] = 0
          encoded[i * 2 + 1] = rawRows[i]
        }
        const compressedXref = deflateSync(encoded)
        parts.push(
          Buffer.concat([
            Buffer.from(
              `8 0 obj\n<< /Type /XRef /Size 9 /W [1 3 1] /Root 1 0 R /Filter /FlateDecode /DecodeParms << /Predictor 12 >> /Length ${compressedXref.length} >>\nstream\n`,
              'latin1',
            ),
            compressedXref,
            Buffer.from(`\nendstream\nendobj\nstartxref\n${xrefPos}\n%%EOF\n`, 'latin1'),
          ]),
        )
        const res = await checkPdfExpansionBudget(Buffer.concat(parts), TEN_MB)
        expect(res.ok).toBe(false)
        if (!res.ok) expect(res.reason).toBe('too_many_form_invocations')
      }

      // B4c: `/Type /XRef` with `/Predictor 2 /Columns 3 /BPC 16` fails closed (`unresolved_filter`)
      {
        const compressedXref = deflateSync(Buffer.alloc(36, 0))
        const b4cPdf = buildRawPdf([
          { objNum: 1, body: Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1') },
          { objNum: 2, body: Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'latin1') },
          { objNum: 3, body: Buffer.from('<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>', 'latin1') },
          { objNum: 4, body: makeStreamBody('', Buffer.from('', 'latin1')) },
          {
            objNum: 8,
            body: makeStreamBody(
              '/Type /XRef /Size 9 /W [1 4 1] /Root 1 0 R /Filter /FlateDecode /DecodeParms << /Predictor 2 /Columns 3 /BPC 16 >>',
              compressedXref,
            ),
          },
        ])
        const res = await checkPdfExpansionBudget(b4cPdf, TEN_MB)
        expect(res.ok).toBe(false)
        if (!res.ok) expect(res.reason).toBe('unresolved_filter')
      }

      // B5: `/Type /ObjStm` with `/DecodeParms << /Predictor 12 /Columns 8 >>` encoding `/Type /Page` bomb
      {
        const pageObjText = '<< /Type /Page /Parent 2 0 R /Contents 4 0 R /Resources << /XObject << /F1 5 0 R >> >> >>'
        const rawObjStm = Buffer.from(`3 0     ${pageObjText}`, 'latin1')
        const paddedLen = Math.ceil(rawObjStm.length / 8) * 8
        const padded = Buffer.alloc(paddedLen, 0x20)
        rawObjStm.copy(padded)
        const numRows = paddedLen / 8
        const pngEncoded = Buffer.alloc(numRows * 9)
        for (let row = 0; row < numRows; row += 1) {
          const ft = row === 0 ? 0 : 1 // row 0 None, rows 1..N PNG Sub
          pngEncoded[row * 9] = ft
          for (let col = 0; col < 8; col += 1) {
            const x = padded[row * 8 + col]
            const left = ft === 1 && col > 0 ? padded[row * 8 + col - 1] : 0
            pngEncoded[row * 9 + 1 + col] = (x - left) & 0xff
          }
        }
        const compressedObjStm = deflateSync(pngEncoded)
        const b5Pdf = buildRawPdf([
          { objNum: 1, body: Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1') },
          { objNum: 2, body: Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'latin1') },
          { objNum: 4, body: makeStreamBody('', Buffer.from(draws, 'latin1')) },
          ...bombForms,
          {
            objNum: 10,
            body: makeStreamBody(
              '/Type /ObjStm /N 1 /First 8 /Filter /FlateDecode /DecodeParms << /Predictor 12 /Columns 8 >>',
              compressedObjStm,
            ),
          },
        ])
        const res = await checkPdfExpansionBudget(b5Pdf, TEN_MB)
        expect(res.ok).toBe(false)
        if (!res.ok) expect(res.reason).toBe('too_many_form_invocations')
      }

      // B6: Decoy traditional `xref` with 65,536 entries inside earlier string fails closed (no silent truncation)
      {
        const parts: Buffer[] = [Buffer.from('%PDF-1.7\n', 'latin1')]
        const offsets = new Map<number, number>()
        const pushObj = (num: number, body: Buffer, prefix = '') => {
          const curLen = parts.reduce((acc, p) => acc + p.length, 0)
          const prefixBuf = Buffer.from(prefix, 'latin1')
          offsets.set(num, curLen + prefixBuf.length)
          parts.push(Buffer.concat([prefixBuf, Buffer.from(`${num} 0 obj\n`, 'latin1'), body, Buffer.from('\nendobj\n', 'latin1')]))
        }
        pushObj(9, Buffer.from(`(xref\n0 65536\n${'1 0 n\n'.repeat(65_536)})`, 'latin1'))
        pushObj(1, Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1'))
        pushObj(2, Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'latin1'))
        pushObj(3, Buffer.from('<< /Type /Page /Parent 2 0 R /Contents 4 0 R /Resources << /XObject << /F1 5 0 R >> >> >>', 'latin1'))
        pushObj(4, makeStreamBody('', Buffer.from(draws, 'latin1')))
        pushObj(5, bombForms[0].body, '9')
        pushObj(6, bombForms[1].body)
        pushObj(7, bombForms[2].body)
        const xrefPos = parts.reduce((acc, p) => acc + p.length, 0)
        let xrefStr = 'xref\n0 10\n0000000000 65535 f \n'
        for (let i = 1; i <= 9; i += 1) {
          const off = offsets.get(i)
          xrefStr += off !== undefined ? `${String(off).padStart(10, '0')} 00000 n \n` : '0000000000 65535 f \n'
        }
        xrefStr += `trailer\n<< /Size 10 /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`
        parts.push(Buffer.from(xrefStr, 'latin1'))
        const res = await checkPdfExpansionBudget(Buffer.concat(parts), TEN_MB)
        expect(res.ok).toBe(false)
        if (!res.ok) expect(res.reason).toBe('too_many_indirect_references')
      }

      // M1: Benign PDF with 5,000 `/Annots` sharing a 500-byte literal `/DA 7 0 R` passes fast without false positive
      {
        const annotsList = Array.from({ length: 5_000 }, () => '6 0 R').join(' ')
        const daLiteral = `(/Helv 12 Tf 0 g ${' '.repeat(480)})`
        const m1Pdf = buildRawPdf([
          { objNum: 1, body: Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1') },
          { objNum: 2, body: Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'latin1') },
          { objNum: 3, body: Buffer.from(`<< /Type /Page /Parent 2 0 R /Annots [${annotsList}] >>`, 'latin1') },
          { objNum: 6, body: Buffer.from('<< /Type /Annot /Subtype /Widget /FT /Tx /Rect [0 0 100 20] /DA 7 0 R >>', 'latin1') },
          { objNum: 7, body: Buffer.from(daLiteral, 'latin1') },
        ])
        const t0 = Date.now()
        const res = await checkPdfExpansionBudget(m1Pdf, TEN_MB)
        expect(res.ok).toBe(true)
        expect(Date.now() - t0).toBeLessThan(1_000)
      }
    })

    it('fails closed when inherited /DR, /DA, /Parent, or /AcroForm /Fields traversal exceeds the depth cap while allowing bounded inheritance', async () => {
      // 1. Bounded widget /Parent chain (depth 32) passes when no further ancestor remains
      {
        const objs: Array<{ objNum: number; body: Buffer }> = [
          { objNum: 1, body: Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1') },
          { objNum: 2, body: Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'latin1') },
          { objNum: 3, body: Buffer.from('<< /Type /Page /Parent 2 0 R /Annots [10 0 R] >>', 'latin1') },
        ]
        // Widget 10 -> Parent 11 -> ... -> Parent 42 (32 parent hops, root 42 has benign /DR and /DA)
        for (let hop = 0; hop < 32; hop += 1) {
          const objNum = 10 + hop
          const nextNum = objNum + 1
          const extra = hop === 0 ? '/Type /Annot /Subtype /Widget /FT /Tx /Rect [0 0 10 10] ' : ''
          objs.push({ objNum, body: Buffer.from(`<< ${extra}/Parent ${nextNum} 0 R >>`, 'latin1') })
        }
        objs.push({
          objNum: 42,
          body: Buffer.from('<< /DR << /Font << /Helv << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> >> >> /DA (/Helv 12 Tf) >>', 'latin1'),
        })
        const res = await checkPdfExpansionBudget(buildRawPdf(objs), TEN_MB)
        expect(res.ok).toBe(true)
      }

      // 2. Unfinished widget /DR inheritance past depth 32 fails closed with too_many_indirect_references
      {
        const objs: Array<{ objNum: number; body: Buffer }> = [
          { objNum: 1, body: Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1') },
          { objNum: 2, body: Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'latin1') },
          { objNum: 3, body: Buffer.from('<< /Type /Page /Parent 2 0 R /Annots [10 0 R] >>', 'latin1') },
        ]
        // 33 parent hops (10 -> 11 -> ... -> 43): hits depth cap with ancestor 43 still remaining
        for (let hop = 0; hop < 33; hop += 1) {
          const objNum = 10 + hop
          const nextNum = objNum + 1
          const extra = hop === 0 ? '/Type /Annot /Subtype /Widget /FT /Tx /Rect [0 0 10 10] ' : ''
          objs.push({ objNum, body: Buffer.from(`<< ${extra}/Parent ${nextNum} 0 R >>`, 'latin1') })
        }
        objs.push({
          objNum: 43,
          body: Buffer.from('<< /DR << /Font << /Helv << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> >> >> >>', 'latin1'),
        })
        const res = await checkPdfExpansionBudget(buildRawPdf(objs), TEN_MB)
        expect(res.ok).toBe(false)
        if (!res.ok) expect(res.reason).toBe('too_many_indirect_references')
      }

      // 3. Unfinished widget /DA inheritance past depth 32 fails closed (even when widget has its own /DR)
      {
        const objs: Array<{ objNum: number; body: Buffer }> = [
          { objNum: 1, body: Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1') },
          { objNum: 2, body: Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'latin1') },
          { objNum: 3, body: Buffer.from('<< /Type /Page /Parent 2 0 R /Annots [10 0 R] >>', 'latin1') },
        ]
        for (let hop = 0; hop < 33; hop += 1) {
          const objNum = 10 + hop
          const nextNum = objNum + 1
          const extra = hop === 0
            ? '/Type /Annot /Subtype /Widget /FT /Tx /Rect [0 0 10 10] /DR << >> '
            : ''
          objs.push({ objNum, body: Buffer.from(`<< ${extra}/Parent ${nextNum} 0 R >>`, 'latin1') })
        }
        objs.push({ objNum: 43, body: Buffer.from('<< /DA (/Helv 12 Tf) >>', 'latin1') })
        const res = await checkPdfExpansionBudget(buildRawPdf(objs), TEN_MB)
        expect(res.ok).toBe(false)
        if (!res.ok) expect(res.reason).toBe('too_many_indirect_references')
      }

      // 4. Unfinished /AcroForm /Fields /Kids traversal past depth 32 fails closed
      {
        const objs: Array<{ objNum: number; body: Buffer }> = [
          { objNum: 1, body: Buffer.from('<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [10 0 R] >> >>', 'latin1') },
          { objNum: 2, body: Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'latin1') },
          { objNum: 3, body: Buffer.from('<< /Type /Page /Parent 2 0 R >>', 'latin1') },
        ]
        // Depth 0..33 = 34 levels of /Kids (node 43 at depth 33 exceeds MAX_PARENT_RESOURCES_DEPTH=32)
        for (let depth = 0; depth < 33; depth += 1) {
          const objNum = 10 + depth
          objs.push({ objNum, body: Buffer.from(`<< /FT /Tx /Kids [${objNum + 1} 0 R] >>`, 'latin1') })
        }
        objs.push({ objNum: 43, body: Buffer.from('<< /FT /Tx /DA (/Helv 12 Tf) >>', 'latin1') })
        const res = await checkPdfExpansionBudget(buildRawPdf(objs), TEN_MB)
        expect(res.ok).toBe(false)
        if (!res.ok) expect(res.reason).toBe('too_many_indirect_references')
      }

      // 5. Unfinished orphan page /Parent resource inheritance past depth 32 fails closed
      {
        const objs: Array<{ objNum: number; body: Buffer }> = [
          { objNum: 1, body: Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1') },
          { objNum: 2, body: Buffer.from('<< /Type /Pages /Kids [] /Count 0 >>', 'latin1') },
          { objNum: 3, body: Buffer.from('<< /Type /Page /Parent 10 0 R /Contents 4 0 R >>', 'latin1') },
          { objNum: 4, body: makeStreamBody('', Buffer.from('q /F1 Do Q', 'latin1')) },
        ]
        for (let hop = 0; hop < 33; hop += 1) {
          const objNum = 10 + hop
          objs.push({ objNum, body: Buffer.from(`<< /Type /Pages /Parent ${objNum + 1} 0 R >>`, 'latin1') })
        }
        objs.push({ objNum: 43, body: Buffer.from('<< /Type /Pages /Resources << >> >>', 'latin1') })
        const res = await checkPdfExpansionBudget(buildRawPdf(objs), TEN_MB)
        expect(res.ok).toBe(false)
        if (!res.ok) expect(res.reason).toBe('too_many_indirect_references')
      }
    })
  })
})
