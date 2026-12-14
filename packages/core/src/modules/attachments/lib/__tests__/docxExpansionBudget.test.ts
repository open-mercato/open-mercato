/** @jest-environment node */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import JSZip from 'jszip'
import {
  DEFAULT_DOCX_MAX_ENTRIES,
  DEFAULT_DOCX_MAX_XML_ELEMENTS,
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
