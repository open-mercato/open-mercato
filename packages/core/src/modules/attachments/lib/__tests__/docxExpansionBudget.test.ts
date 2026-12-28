/** @jest-environment node */
import crypto from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import JSZip from 'jszip'
import {
  DEFAULT_DOCX_MAX_ENTRIES,
  DEFAULT_DOCX_MAX_XML_ELEMENTS,
  DEFAULT_DOCX_MAX_XML_NAMESPACE_BYTES,
  DEFAULT_DOCX_MAX_XML_UNIQUE_TAG_NAMES,
  fitsDocxExpansionBudget,
} from '../docxExpansionBudget'
import { createDocxStructureEngine } from '../documentStructure/engines/docx'
import { DocumentStructureFileTooLargeError } from '../documentStructure/engines/text'

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
const TEN_MB = 10 * 1024 * 1024

let workDir: string

beforeAll(() => {
  workDir = mkdtempSync(path.join(tmpdir(), 'om-docx-budget-'))
})

afterAll(() => {
  rmSync(workDir, { recursive: true, force: true })
})

async function buildZip(
  entries: Array<{ name: string; content: string | Buffer }>,
  compression: 'DEFLATE' | 'STORE' = 'DEFLATE',
): Promise<Buffer> {
  const zip = new JSZip()
  for (const entry of entries) {
    zip.file(entry.name, entry.content)
  }
  return zip.generateAsync({ type: 'nodebuffer', compression })
}

async function buildMinimalValidDocx(bodyText = 'Hello world'): Promise<Buffer> {
  return buildZip([
    {
      name: '[Content_Types].xml',
      content:
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
        '<Default Extension="xml" ContentType="application/xml"/>' +
        '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
        '</Types>',
    },
    {
      name: '_rels/.rels',
      content:
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
        '</Relationships>',
    },
    {
      name: 'word/document.xml',
      content:
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
        `<w:body><w:p><w:r><w:t>${bodyText}</w:t></w:r></w:p></w:body>` +
        '</w:document>',
    },
  ])
}

describe('fitsDocxExpansionBudget', () => {
  it('accepts a valid DOCX archive within default caps', async () => {
    const archive = await buildMinimalValidDocx('Valid quarterly report')
    await expect(fitsDocxExpansionBudget(archive, TEN_MB)).resolves.toBe(true)
  })

  it('rejects a small compressed XML-node amplification bomb under the 10 MB byte cap', async () => {
    // 20,000 paragraphs * 3 open tags (<w:p><w:r><w:t>) = 60,000 XML elements (> 50,000 default cap)
    // while uncompressed payload is well under 10 MB (~700 KB) and compressed size is a few KB.
    const repeatedParagraphs = '<w:p><w:r><w:t>x</w:t></w:r></w:p>'.repeat(20_000)
    const documentXml =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      `<w:document><w:body>${repeatedParagraphs}</w:body></w:document>`
    const archive = await buildZip([{ name: 'word/document.xml', content: documentXml }], 'DEFLATE')

    expect(documentXml.length).toBeLessThan(TEN_MB)
    await expect(fitsDocxExpansionBudget(archive, TEN_MB)).resolves.toBe(false)
    // Even if compression ratio cap is relaxed, the XML element cap alone must reject it.
    await expect(
      fitsDocxExpansionBudget(archive, TEN_MB, { maxCompressionRatio: 100_000 }),
    ).resolves.toBe(false)
    // Raising the XML element cap above the payload allows it when ratio is also relaxed.
    await expect(
      fitsDocxExpansionBudget(archive, TEN_MB, {
        maxCompressionRatio: 100_000,
        maxXmlElements: 65_000,
      }),
    ).resolves.toBe(true)
  })

  it('rejects an uncompressed (STORE) XML-node bomb across multiple .xml/.rels parts', async () => {
    const partA = '<w:p><w:r><w:t/></w:r></w:p>'.repeat(9_000) // 27,000 open tags
    const partB = '<Relationship Id="r1" Target="x"/>'.repeat(25_000) // 25,000 open tags
    const archive = await buildZip(
      [
        { name: 'word/document.xml', content: `<w:document>${partA}</w:document>` },
        { name: 'word/_rels/document.xml.rels', content: `<Relationships>${partB}</Relationships>` },
      ],
      'STORE',
    )

    expect(27_000 + 25_000).toBeGreaterThan(DEFAULT_DOCX_MAX_XML_ELEMENTS)
    await expect(fitsDocxExpansionBudget(archive, TEN_MB)).resolves.toBe(false)
  })

  it('rejects archives that exceed the entry-count cap', async () => {
    const entries = Array.from({ length: DEFAULT_DOCX_MAX_ENTRIES + 1 }, (_, index) => ({
      name: `part-${index}.xml`,
      content: '<p/>',
    }))
    const archive = await buildZip(entries, 'STORE')

    await expect(fitsDocxExpansionBudget(archive, TEN_MB)).resolves.toBe(false)
    await expect(
      fitsDocxExpansionBudget(archive, TEN_MB, { maxEntries: DEFAULT_DOCX_MAX_ENTRIES + 1 }),
    ).resolves.toBe(true)
  })

  it('rejects deflated entries exceeding the compression-ratio cap above the size floor', async () => {
    // 256 KB of identical spaces has almost zero XML tags, fits under 10 MB,
    // but compresses by > 500:1 (far above the 100:1 default cap).
    const archive = await buildZip(
      [{ name: 'word/document.xml', content: `<w:document>${' '.repeat(256 * 1024)}</w:document>` }],
      'DEFLATE',
    )

    await expect(fitsDocxExpansionBudget(archive, TEN_MB)).resolves.toBe(false)
    await expect(
      fitsDocxExpansionBudget(archive, TEN_MB, { maxCompressionRatio: 2_000 }),
    ).resolves.toBe(true)
  })

  it('rejects a DOCX with 2,500 distinct unclosed tag names (issue #14649)', async () => {
    const distinctTags = Array.from({ length: 2_500 }, (_, i) => `<t${i}>`).join('')
    const documentXml =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${distinctTags}short text</w:body></w:document>`
    const archive = await buildZip([{ name: 'word/document.xml', content: documentXml }], 'STORE')

    expect(DEFAULT_DOCX_MAX_XML_UNIQUE_TAG_NAMES).toBe(300)
    await expect(fitsDocxExpansionBudget(archive, TEN_MB)).resolves.toBe(false)
    await expect(
      fitsDocxExpansionBudget(archive, TEN_MB, { maxXmlUniqueTagNames: 2_600 }),
    ).resolves.toBe(true)
  })

  it('rejects a DOCX with 2,500 distinct immediately-closed tag names (issue #14649)', async () => {
    const distinctClosedTags = Array.from({ length: 2_500 }, (_, i) => `<t${i}></t${i}>`).join('')
    const documentXml =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${distinctClosedTags}short text</w:body></w:document>`
    const archive = await buildZip([{ name: 'word/document.xml', content: documentXml }], 'STORE')

    await expect(fitsDocxExpansionBudget(archive, TEN_MB)).resolves.toBe(false)
  })

  it('rejects a DOCX with a 1 MB namespace value and 200 prefixed attributes (issue #14649)', async () => {
    const hugeNamespace = `http://example.com/${'a'.repeat(1024 * 1024)}`
    const attrs = Array.from({ length: 200 }, (_, i) => `p:a${i}="1"`).join(' ')
    const documentXml =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:p="${hugeNamespace}">` +
      `<w:body><w:p ${attrs}><w:r><w:t>hello</w:t></w:r></w:p></w:body></w:document>`
    const archive = await buildZip([{ name: 'word/document.xml', content: documentXml }], 'STORE')

    expect(DEFAULT_DOCX_MAX_XML_NAMESPACE_BYTES).toBe(2_048)
    await expect(fitsDocxExpansionBudget(archive, TEN_MB)).resolves.toBe(false)
    await expect(
      fitsDocxExpansionBudget(archive, TEN_MB, { maxXmlNamespaceBytes: hugeNamespace.length }),
    ).resolves.toBe(true)
  })

  it('rejects oversized default xmlns, unquoted xmlns, and missing-equals xmlns values', async () => {
    const oversized = `http://example.com/${'b'.repeat(DEFAULT_DOCX_MAX_XML_NAMESPACE_BYTES)}`
    const variants = [
      `<w:document xmlns="${oversized}"><w:body/></w:document>`,
      `<w:document xmlns:p='${oversized}'><w:body/></w:document>`,
      `<w:document xmlns:p = "${oversized}"><w:body/></w:document>`,
      `<w:document xmlns:p=${oversized}><w:body/></w:document>`,
      `<w:document xmlns:p"${oversized}"><w:body/></w:document>`,
    ]
    for (const xml of variants) {
      const archive = await buildZip([{ name: 'word/document.xml', content: xml }], 'STORE')
      await expect(fitsDocxExpansionBudget(archive, TEN_MB)).resolves.toBe(false)
    }
  })

  it('enforces distinct tag name and namespace byte limits for UTF-16LE and UTF-16BE XML', async () => {
    const distinctXml = `<w:document>${Array.from({ length: 350 }, (_, i) => `<u${i}>`).join('')}</w:document>`
    const utf16leTags = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(distinctXml, 'utf16le')])
    const utf16beTags = Buffer.from(utf16leTags)
    utf16beTags.swap16()

    await expect(
      fitsDocxExpansionBudget(await buildZip([{ name: 'word/document.xml', content: utf16leTags }], 'STORE'), TEN_MB),
    ).resolves.toBe(false)
    await expect(
      fitsDocxExpansionBudget(await buildZip([{ name: 'word/document.xml', content: utf16beTags }], 'STORE'), TEN_MB),
    ).resolves.toBe(false)

    const longNsXml = `<w:document xmlns:p="http://example.com/${'z'.repeat(2_048)}"><w:body/></w:document>`
    const utf16leNs = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(longNsXml, 'utf16le')])
    const utf16beNs = Buffer.from(utf16leNs)
    utf16beNs.swap16()

    await expect(
      fitsDocxExpansionBudget(await buildZip([{ name: 'word/document.xml', content: utf16leNs }], 'STORE'), TEN_MB),
    ).resolves.toBe(false)
    await expect(
      fitsDocxExpansionBudget(await buildZip([{ name: 'word/document.xml', content: utf16beNs }], 'STORE'), TEN_MB),
    ).resolves.toBe(false)
  })

  it('rejects distinct tags hidden inside a malformed quoted attribute that falls back to tag scanning', async () => {
    const hidden = `<foo a="${Array.from({ length: 350 }, (_, i) => `<h${i}>`).join('')}" =bad`
    const archive = await buildZip([{ name: 'word/document.xml', content: hidden }], 'STORE')
    await expect(fitsDocxExpansionBudget(archive, TEN_MB)).resolves.toBe(false)
  })

  it('accepts one tag name repeated 2,500 times, long non-xmlns attributes, and embedded binary media', async () => {
    const repeatedSameTag = '<w:p><w:r><w:t>ok</w:t></w:r></w:p>'.repeat(2_500)
    const longNormalAttr = 'v'.repeat(16_384)
    const documentXml =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">` +
      `<w:body><w:p w:customData="${longNormalAttr}">${repeatedSameTag}</w:p></w:body></w:document>`
    // 2 MB random binary bytes simulating a large embedded JPEG photo
    const binaryPhoto = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), crypto.randomBytes(2 * 1024 * 1024)])
    const archive = await buildZip(
      [
        {
          name: '_rels/.rels',
          content:
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
            '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
            '</Relationships>',
        },
        {
          name: 'word/_rels/document.xml.rels',
          content:
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
            '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/photo.jpg"/>' +
            '</Relationships>',
        },
        { name: 'word/document.xml', content: documentXml },
        { name: 'word/media/photo.jpg', content: binaryPhoto },
      ],
      'STORE',
    )

    await expect(fitsDocxExpansionBudget(archive, TEN_MB)).resolves.toBe(true)
  })

  it('rejects malicious XML disguised under word/media/ when targeted by a non-image relationship', async () => {
    const evilXml = `<w:document>${Array.from({ length: 350 }, (_, i) => `<m${i}>`).join('')}</w:document>`
    const archive = await buildZip(
      [
        {
          name: '_rels/.rels',
          content:
            '<r:Relationships xmlns:r="http://schemas.openxmlformats.org/package/2006/relationships">' +
            '<r:Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/media/evil&#46;png"/>' +
            '</r:Relationships>',
        },
        { name: 'word/media/evil.png', content: evilXml },
      ],
      'STORE',
    )

    await expect(fitsDocxExpansionBudget(archive, TEN_MB)).resolves.toBe(false)
  })

  it('rejects invalid positive options fail-closed', async () => {
    const archive = await buildMinimalValidDocx('ok')
    await expect(fitsDocxExpansionBudget(archive, TEN_MB, { maxXmlUniqueTagNames: 0 })).resolves.toBe(false)
    await expect(fitsDocxExpansionBudget(archive, TEN_MB, { maxXmlNamespaceBytes: -1 })).resolves.toBe(false)
    await expect(fitsDocxExpansionBudget(archive, TEN_MB, { maxXmlUniqueTagNames: Number.NaN })).resolves.toBe(false)
  })

  it('scans repeated unclosed comments, PIs, CDATA sections, and malformed rels tags in linear time', async () => {
    const adversarial = await buildZip(
      [
        { name: '_rels/.rels', content: '<Relationship a="'.repeat(20_000) },
        { name: 'word/comments-unclosed.xml', content: '<!--'.repeat(30_000) },
        { name: 'word/pi-unclosed.xml', content: '<?'.repeat(30_000) },
        { name: 'word/cdata-unclosed.xml', content: '<![CDATA['.repeat(20_000) },
      ],
      'STORE',
    )
    const start = Date.now()
    await fitsDocxExpansionBudget(adversarial, TEN_MB)
    expect(Date.now() - start).toBeLessThan(1_000)
  })
})

describe('createDocxStructureEngine expansion budget enforcement', () => {
  it('rejects an XML-node bomb before calling convertToHtml', async () => {
    const bomb = await buildZip(
      [
        {
          name: 'word/document.xml',
          content: `<w:document>${'<w:p><w:r><w:t>a</w:t></w:r></w:p>'.repeat(20_000)}</w:document>`,
        },
      ],
      'DEFLATE',
    )
    const filePath = path.join(workDir, 'xml-bomb.docx')
    writeFileSync(filePath, bomb)

    const convertToHtml = jest.fn(async () => '<p>should never run</p>')
    const engine = createDocxStructureEngine({ convertToHtml })

    await expect(engine.extract({ filePath, mimeType: DOCX_MIME, extension: 'docx' })).rejects.toBeInstanceOf(
      DocumentStructureFileTooLargeError,
    )
    expect(convertToHtml).not.toHaveBeenCalled()
  })

  it('rejects many distinct tag names and oversized xmlns before calling convertToHtml', async () => {
    const manyTags = await buildZip(
      [
        {
          name: 'word/document.xml',
          content: `<w:document>${Array.from({ length: 500 }, (_, i) => `<n${i}>`).join('')}</w:document>`,
        },
      ],
      'STORE',
    )
    const longNs = await buildZip(
      [
        {
          name: 'word/document.xml',
          content: `<w:document xmlns:p="http://example.com/${'q'.repeat(4_096)}"><w:body/></w:document>`,
        },
      ],
      'STORE',
    )
    const manyTagsPath = path.join(workDir, 'many-tags.docx')
    const longNsPath = path.join(workDir, 'long-ns.docx')
    writeFileSync(manyTagsPath, manyTags)
    writeFileSync(longNsPath, longNs)

    const convertToHtml = jest.fn(async () => '<p>should never run</p>')
    const engine = createDocxStructureEngine({ convertToHtml })

    await expect(engine.extract({ filePath: manyTagsPath, mimeType: DOCX_MIME, extension: 'docx' })).rejects.toBeInstanceOf(
      DocumentStructureFileTooLargeError,
    )
    await expect(engine.extract({ filePath: longNsPath, mimeType: DOCX_MIME, extension: 'docx' })).rejects.toBeInstanceOf(
      DocumentStructureFileTooLargeError,
    )
    expect(convertToHtml).not.toHaveBeenCalled()
  })

  it('rejects an archive exceeding maxEntries before calling convertToHtml', async () => {
    const entries = Array.from({ length: 12 }, (_, i) => ({
      name: `word/entry-${i}.xml`,
      content: '<w:p/>',
    }))
    const archive = await buildZip(entries, 'STORE')
    const filePath = path.join(workDir, 'many-entries.docx')
    writeFileSync(filePath, archive)

    const convertToHtml = jest.fn(async () => '<p>should never run</p>')
    const engine = createDocxStructureEngine({
      convertToHtml,
      expansionBudget: { maxEntries: 5 },
    })

    await expect(engine.extract({ filePath, mimeType: DOCX_MIME, extension: 'docx' })).rejects.toBeInstanceOf(
      DocumentStructureFileTooLargeError,
    )
    expect(convertToHtml).not.toHaveBeenCalled()
  })

  it('rejects many distinct tag names and oversized xmlns before calling convertToHtml', async () => {
    const manyTags = await buildZip(
      [
        {
          name: 'word/document.xml',
          content: `<w:document>${Array.from({ length: 500 }, (_, i) => `<n${i}>`).join('')}</w:document>`,
        },
      ],
      'STORE',
    )
    const longNs = await buildZip(
      [
        {
          name: 'word/document.xml',
          content: `<w:document xmlns:p="http://example.com/${'q'.repeat(4_096)}"><w:body/></w:document>`,
        },
      ],
      'STORE',
    )
    const manyTagsPath = path.join(workDir, 'many-tags.docx')
    const longNsPath = path.join(workDir, 'long-ns.docx')
    writeFileSync(manyTagsPath, manyTags)
    writeFileSync(longNsPath, longNs)

    const convertToHtml = jest.fn(async () => '<p>should never run</p>')
    const engine = createDocxStructureEngine({ convertToHtml })

    await expect(engine.extract({ filePath: manyTagsPath, mimeType: DOCX_MIME, extension: 'docx' })).rejects.toBeInstanceOf(
      DocumentStructureFileTooLargeError,
    )
    await expect(engine.extract({ filePath: longNsPath, mimeType: DOCX_MIME, extension: 'docx' })).rejects.toBeInstanceOf(
      DocumentStructureFileTooLargeError,
    )
    expect(convertToHtml).not.toHaveBeenCalled()
  })

  it('extracts a valid DOCX normally through both default mammoth and injected convertToHtml', async () => {
    const archive = await buildMinimalValidDocx('Budget check passed')
    const filePath = path.join(workDir, 'valid.docx')
    writeFileSync(filePath, archive)

    const defaultEngine = createDocxStructureEngine()
    const defaultResult = await defaultEngine.extract({ filePath, mimeType: DOCX_MIME, extension: 'docx' })
    expect(defaultResult.blocks).toEqual([
      { text: 'Budget check passed', page: null, source: 'docx' },
    ])

    const convertToHtml = jest.fn(async () => '<p>Injected output</p>')
    const injectedEngine = createDocxStructureEngine({ convertToHtml })
    const injectedResult = await injectedEngine.extract({ filePath, mimeType: DOCX_MIME, extension: 'docx' })
    expect(convertToHtml).toHaveBeenCalledWith(filePath)
    expect(injectedResult.blocks).toEqual([
      { text: 'Injected output', page: null, source: 'docx' },
    ])
  })

  it('rejects XML-element amplification hidden in a non-.xml relationship target (even with leading bytes)', async () => {
    const renamedXml = `<?xml version="1.0"?><w:document>${'<w:p/>'.repeat(1_200)}</w:document>`
    const archive = await buildZip(
      [
        { name: 'word/document.bin', content: renamedXml },
      ],
      'STORE',
    )
    await expect(
      fitsDocxExpansionBudget(archive, 10 * 1024 * 1024, { maxXmlElements: 500 }),
    ).resolves.toBe(false)

    // Leading garbage byte before root element (accepted by @xmldom/xmldom) is also rejected
    const prefixedArchive = await buildZip(
      [
        { name: 'word/document.bin', content: `x<w:document>${'<w:p/>'.repeat(1_200)}</w:document>` },
      ],
      'STORE',
    )
    await expect(
      fitsDocxExpansionBudget(prefixedArchive, 10 * 1024 * 1024, { maxXmlElements: 500 }),
    ).resolves.toBe(false)

    // Binary media (PNG header containing '<' bytes later) must still pass without false positive
    const pngBytes = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.alloc(2_000, 0x3c),
    ])
    const withMedia = await buildZip(
      [
        { name: 'word/document.xml', content: '<w:document><w:body><w:p/></w:body></w:document>' },
        { name: 'word/media/image1.png', content: pngBytes },
      ],
      'STORE',
    )
    await expect(
      fitsDocxExpansionBudget(withMedia, 10 * 1024 * 1024, { maxXmlElements: 500 }),
    ).resolves.toBe(true)
  })
})
