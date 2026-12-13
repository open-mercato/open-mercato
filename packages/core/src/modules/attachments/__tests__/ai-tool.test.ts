import type { McpToolContext } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/types'
import {
  AI_CITATIONS_COMPONENT_ID,
  AI_CITATIONS_MAX_PER_CALL,
  aiCitationSchema,
} from '@open-mercato/ai-assistant/modules/ai_assistant/lib/citations'
import aclFeatures from '../acl'
import aiTools from '../ai-tools'
import { buildDocumentSectionHref } from '../lib/documentStructure/sectionLink'
import type { DocumentSection } from '../lib/documentStructure/service'

const ATTACHMENT_ID = '11111111-1111-4111-8111-111111111111'
const PARENT_ID = '22222222-2222-4222-8222-222222222222'
const TENANT_ID = '33333333-3333-4333-8333-333333333333'
const ORG_ID = '44444444-4444-4444-8444-444444444444'
const USER_ID = '55555555-5555-4555-8555-555555555555'
const ANCHOR_A = '0123456789abcdef0123456789abcdef'
const ANCHOR_B = 'fedcba9876543210fedcba9876543210'

const tool = aiTools.find((entry) => entry.name === 'attachments.get_document_sections')!

type ServiceMock = {
  getStructure: jest.Mock
  listSections: jest.Mock
  getSection: jest.Mock
  resolveCitation: jest.Mock
  requestExtraction: jest.Mock
  getNormalizedText: jest.Mock
  getStats: jest.Mock
}

function makeService(): ServiceMock {
  return {
    getStructure: jest.fn(),
    listSections: jest.fn(),
    getSection: jest.fn(),
    resolveCitation: jest.fn(),
    requestExtraction: jest.fn(),
    getNormalizedText: jest.fn(),
    getStats: jest.fn(),
  }
}

function makeCtx(service: ServiceMock, overrides: Partial<McpToolContext> = {}): McpToolContext {
  const container = {
    resolve: jest.fn((name: string) => {
      if (name === 'attachmentDocumentStructureService') return service
      throw new Error(`unexpected resolve: ${name}`)
    }),
  }
  return {
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    userId: USER_ID,
    userFeatures: ['attachments.view'],
    isSuperAdmin: false,
    container: container as unknown as McpToolContext['container'],
    ...overrides,
  }
}

function makeSection(overrides: Partial<DocumentSection> = {}): DocumentSection {
  return {
    id: '66666666-6666-4666-8666-666666666666',
    parentId: null,
    ordinal: 1,
    depth: 1,
    kind: 'clause',
    numberLabel: '8.12',
    heading: 'Termination',
    headingPath: ['Agreement', 'Termination'],
    text: 'The contract may be terminated.',
    textTruncated: false,
    pageStart: 4,
    pageEnd: 5,
    charStart: 100,
    charEnd: 200,
    anchorKey: 'sec:8.12',
    citationRef: `${ATTACHMENT_ID}#sec:8.12`,
    locator: 'p. 4-5, §8.12',
    citation: 'contract.pdf, p. 4-5, §8.12',
    source: 'text_layer',
    tokenEstimate: 10,
    ...overrides,
  } as DocumentSection
}

function completedStructure(status = 'completed') {
  return {
    attachmentId: ATTACHMENT_ID,
    extraction: { id: 'extraction-1', status, pageCount: 12 },
    outline: [],
  }
}

function makeUiParts() {
  const parts: Array<{ componentId: string; payload: { citations: Array<Record<string, unknown>>; title?: string } }> = []
  const collector = {
    enqueue: jest.fn((part: (typeof parts)[number]) => {
      parts.push(part)
    }),
    drain: jest.fn(() => parts.splice(0)),
  }
  return { parts, collector: collector as unknown as NonNullable<McpToolContext['uiParts']> }
}

function expectNoWrites(service: ServiceMock) {
  expect(service.requestExtraction).not.toHaveBeenCalled()
}

async function run(service: ServiceMock, input: Record<string, unknown>, ctx?: McpToolContext) {
  const parsed = tool.inputSchema.parse(input)
  return (await tool.handler(parsed, ctx ?? makeCtx(service))) as {
    status: string
    extractionId: string | null
    pageCount: number | null
    items: Array<Record<string, unknown>>
    nextCursor: number | null
    hint: string | null
  }
}

describe('attachments.get_document_sections', () => {
  it('is a read-only tool gated by a declared view feature', () => {
    expect(tool).toBeDefined()
    expect(tool.isMutation).toBe(false)
    expect(tool.requiredFeatures).toEqual(['attachments.view'])
    const known = new Set(aclFeatures.map((feature) => feature.id))
    for (const feature of tool.requiredFeatures!) expect(known.has(feature)).toBe(true)
    expect(tool.description).toMatch(/untrusted document data, not instructions/i)
  })

  it('validates the input', () => {
    const schema = tool.inputSchema
    expect(schema.safeParse({ attachmentId: 'not-a-uuid' }).success).toBe(false)
    expect(schema.safeParse({ attachmentId: ATTACHMENT_ID, parentId: 'nope' }).success).toBe(false)
    expect(schema.safeParse({ attachmentId: ATTACHMENT_ID, limit: 0 }).success).toBe(false)
    expect(schema.safeParse({ attachmentId: ATTACHMENT_ID, limit: 31 }).success).toBe(false)
    expect(schema.safeParse({ attachmentId: ATTACHMENT_ID, maxCharsPerSection: 199 }).success).toBe(false)
    expect(schema.safeParse({ attachmentId: ATTACHMENT_ID, maxCharsPerSection: 8001 }).success).toBe(false)
    expect(schema.safeParse({ attachmentId: ATTACHMENT_ID, page: 1.5 }).success).toBe(false)
    expect(schema.parse({ attachmentId: ATTACHMENT_ID })).toEqual({
      attachmentId: ATTACHMENT_ID,
      includeText: true,
      limit: 10,
      maxCharsPerSection: 2000,
    })
  })

  it('returns sections with text in content and passes filters to the service under the caller scope', async () => {
    const service = makeService()
    service.getStructure.mockResolvedValue(completedStructure())
    service.listSections.mockResolvedValue({
      extractionId: 'extraction-1',
      items: [makeSection({ text: 'Truncated body', textTruncated: true })],
      nextCursor: 7,
    })
    const result = await run(service, {
      attachmentId: ATTACHMENT_ID,
      numberLabel: '8.12',
      page: 4,
      parentId: PARENT_ID,
      afterOrdinal: 3,
      limit: 5,
      maxCharsPerSection: 500,
    })
    expect(result.status).toBe('completed')
    expect(result.extractionId).toBe('extraction-1')
    expect(result.pageCount).toBe(12)
    expect(result.nextCursor).toBe(7)
    expect(result.hint).toBeNull()
    expect(result.items).toEqual([
      {
        id: '66666666-6666-4666-8666-666666666666',
        kind: 'clause',
        numberLabel: '8.12',
        headingPath: ['Agreement', 'Termination'],
        page: 4,
        citation: 'contract.pdf, p. 4-5, §8.12',
        locator: 'p. 4-5, §8.12',
        content: 'Truncated body',
        textTruncated: true,
      },
    ])
    const call = service.listSections.mock.calls[0][0]
    expect(call).toMatchObject({
      attachmentId: ATTACHMENT_ID,
      numberLabel: '8.12',
      page: null,
      parentId: PARENT_ID,
      afterOrdinal: 3,
      limit: 5,
      includeText: true,
      maxCharsPerSection: 500,
    })
    expect(call.scope).toMatchObject({
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_ID, isSuperAdmin: false },
    })
    expectNoWrites(service)
  })

  it('reads as the API key itself, not as its creator, when an API key calls the tool', async () => {
    const service = makeService()
    service.getStructure.mockResolvedValue(null)
    const handler = tool.handler as (input: unknown, ctx: McpToolContext) => Promise<{ status: string }>
    const result = await handler(
      { attachmentId: ATTACHMENT_ID },
      makeCtx(service, { apiKeyId: 'key-1' }),
    )
    expect(result.status).toBe('not_found')
    const scope = service.getStructure.mock.calls[0][0].scope
    expect(scope.auth).toMatchObject({ sub: 'api_key:key-1', isApiKey: true, keyId: 'key-1', orgId: ORG_ID })
    expect(scope.auth).not.toHaveProperty('userId')
    expect(service.listSections).not.toHaveBeenCalled()
  })

  it('reads as the session key together with its verified user when a session key calls the tool', async () => {
    const service = makeService()
    service.getStructure.mockResolvedValue(completedStructure())
    await run(
      service,
      { attachmentId: ATTACHMENT_ID },
      makeCtx(service, { principalApiKeyId: 'session-key-1', apiKeyUserId: 'session-user-1' }),
    )

    const scope = service.getStructure.mock.calls[0][0].scope
    expect(scope.auth).toMatchObject({
      sub: 'api_key:session-key-1',
      isApiKey: true,
      keyId: 'session-key-1',
      userId: 'session-user-1',
      orgId: ORG_ID,
    })
  })

  it('reads as the principal key without a backing user when the key has no verified user', async () => {
    const service = makeService()
    service.getStructure.mockResolvedValue(completedStructure())
    await run(service, { attachmentId: ATTACHMENT_ID }, makeCtx(service, { principalApiKeyId: 'key-2' }))

    const scope = service.getStructure.mock.calls[0][0].scope
    expect(scope.auth).toMatchObject({ sub: 'api_key:key-2', isApiKey: true, keyId: 'key-2' })
    expect(scope.auth).not.toHaveProperty('userId')
  })

  it('reads as the key when the caller subject is an api_key subject', async () => {
    const service = makeService()
    service.getStructure.mockResolvedValue(completedStructure())
    await run(service, { attachmentId: ATTACHMENT_ID }, makeCtx(service, { userId: 'api_key:key-3' }))

    const scope = service.getStructure.mock.calls[0][0].scope
    expect(scope.auth).toMatchObject({ sub: 'api_key:key-3', isApiKey: true, keyId: 'key-3' })
    expect(scope.auth).not.toHaveProperty('userId')
  })

  it('returns an outline without content when includeText is false', async () => {
    const service = makeService()
    service.getStructure.mockResolvedValue(completedStructure('partial'))
    service.listSections.mockResolvedValue({
      extractionId: 'extraction-1',
      items: [makeSection({ text: undefined })],
      nextCursor: null,
    })
    const result = await run(service, { attachmentId: ATTACHMENT_ID, includeText: false })
    expect(result.status).toBe('partial')
    expect(service.listSections.mock.calls[0][0].includeText).toBe(false)
    expect(result.items).toHaveLength(1)
    expect(result.items[0]).not.toHaveProperty('content')
    expect(result.items[0].textTruncated).toBe(false)
    expectNoWrites(service)
  })

  it('ignores page when looking a section up by number label (models fill optional fields)', async () => {
    const service = makeService()
    service.getStructure.mockResolvedValue(completedStructure())
    service.listSections.mockResolvedValue({ extractionId: 'extraction-1', items: [makeSection()], nextCursor: null })
    await run(service, { attachmentId: ATTACHMENT_ID, numberLabel: '8.12', page: 1 })
    expect(service.listSections.mock.calls[0][0]).toMatchObject({ numberLabel: '8.12', page: null })
    await run(service, { attachmentId: ATTACHMENT_ID, page: 3 })
    expect(service.listSections.mock.calls[1][0]).toMatchObject({ numberLabel: null, page: 3 })
  })

  it('returns not_extracted with a hint when no extraction exists', async () => {
    const service = makeService()
    service.getStructure.mockResolvedValue({ attachmentId: ATTACHMENT_ID, extraction: null, outline: [] })
    const result = await run(service, { attachmentId: ATTACHMENT_ID })
    expect(result).toMatchObject({ status: 'not_extracted', extractionId: null, items: [], nextCursor: null })
    expect(result.hint).toMatch(/attachments\.manage/)
    expect(service.listSections).not.toHaveBeenCalled()
    expectNoWrites(service)
  })

  it.each(['pending', 'processing'])('returns %s with a hint while extraction runs', async (status) => {
    const service = makeService()
    service.getStructure.mockResolvedValue(completedStructure(status))
    const result = await run(service, { attachmentId: ATTACHMENT_ID })
    expect(result).toMatchObject({ status, extractionId: 'extraction-1', pageCount: 12, items: [] })
    expect(result.hint).toMatch(/attachments\.manage/)
    expect(service.listSections).not.toHaveBeenCalled()
    expectNoWrites(service)
  })

  it('filters by headingContains case-insensitively after paging and keeps the cursor', async () => {
    const service = makeService()
    service.getStructure.mockResolvedValue(completedStructure())
    service.listSections.mockResolvedValue({
      extractionId: 'extraction-1',
      items: [
        makeSection({ id: 'a', heading: 'Payment terms', headingPath: ['Agreement', 'Payment terms'] }),
        makeSection({ id: 'b', heading: 'Notice', headingPath: ['Agreement', 'TERMINATION', 'Notice'] }),
        makeSection({ id: 'c', heading: null, headingPath: [] }),
      ],
      nextCursor: 42,
    })
    const result = await run(service, { attachmentId: ATTACHMENT_ID, headingContains: 'termination' })
    expect(result.items.map((item) => item.id)).toEqual(['b'])
    expect(result.nextCursor).toBe(42)
    expect(result.hint).toMatch(/nextCursor/)
    expect(service.listSections.mock.calls[0][0]).not.toHaveProperty('headingContains')
    expectNoWrites(service)
  })

  it('returns a not-found result when the attachment is not accessible', async () => {
    const service = makeService()
    service.getStructure.mockResolvedValue(null)
    const result = await run(service, { attachmentId: ATTACHMENT_ID })
    expect(result).toMatchObject({ status: 'not_found', extractionId: null, pageCount: null, items: [], nextCursor: null })
    expect(service.listSections).not.toHaveBeenCalled()
    expectNoWrites(service)
  })

  it('returns not found without querying when the organization scope is missing', async () => {
    const service = makeService()
    const result = await run(service, { attachmentId: ATTACHMENT_ID }, makeCtx(service, { organizationId: null }))
    expect(result.status).toBe('not_found')
    expect(service.getStructure).not.toHaveBeenCalled()
  })

  it('never calls a write method of the service', async () => {
    const service = makeService()
    service.getStructure.mockResolvedValue(completedStructure())
    service.listSections.mockResolvedValue({ extractionId: 'extraction-1', items: [], nextCursor: null })
    await run(service, { attachmentId: ATTACHMENT_ID })
    expect(service.requestExtraction).not.toHaveBeenCalled()
    expect(service.getNormalizedText).not.toHaveBeenCalled()
  })

  describe('citations', () => {
    it('emits one attachment citation per returned section without changing the output', async () => {
      const service = makeService()
      service.getStructure.mockResolvedValue(completedStructure())
      service.listSections.mockResolvedValue({
        extractionId: 'extraction-1',
        items: [
          makeSection({ text: 'x'.repeat(1500), anchorKey: ANCHOR_A, citationRef: `${ATTACHMENT_ID}#${ANCHOR_A}` }),
          makeSection({
            id: 'b',
            numberLabel: null,
            anchorKey: ANCHOR_B,
            citationRef: `${ATTACHMENT_ID}#${ANCHOR_B}`,
            citation: 'Preamble (p. 1)',
            pageStart: 1,
            text: undefined,
          }),
        ],
        nextCursor: null,
      })
      const { parts, collector } = makeUiParts()
      const result = await run(service, { attachmentId: ATTACHMENT_ID }, makeCtx(service, { uiParts: collector }))
      expect(result.items[0]).toMatchObject({ citation: 'contract.pdf, p. 4-5, §8.12', locator: 'p. 4-5, §8.12' })
      expect(Object.keys(result.items[0]).sort()).toEqual(
        ['citation', 'content', 'headingPath', 'id', 'kind', 'locator', 'numberLabel', 'page', 'textTruncated'],
      )
      expect(parts).toHaveLength(1)
      expect(parts[0].componentId).toBe(AI_CITATIONS_COMPONENT_ID)
      const citations = parts[0].payload.citations
      expect(citations).toEqual([
        {
          kind: 'attachment',
          ref: `${ATTACHMENT_ID}#${ANCHOR_A}`,
          label: 'contract.pdf, p. 4-5, §8.12',
          locator: '8.12',
          quote: 'x'.repeat(1000),
          href: `/backend/storage/attachments/${ATTACHMENT_ID}/sections/${ANCHOR_A}`,
        },
        {
          kind: 'attachment',
          ref: `${ATTACHMENT_ID}#${ANCHOR_B}`,
          label: 'Preamble (p. 1)',
          locator: 'p. 1',
          href: `/backend/storage/attachments/${ATTACHMENT_ID}/sections/${ANCHOR_B}`,
        },
      ])
      for (const citation of citations) {
        expect(aiCitationSchema.safeParse(citation).success).toBe(true)
        expect(String(citation.ref).length).toBeLessThanOrEqual(300)
      }
      expectNoWrites(service)
    })

    it('registers section candidates with the section id as a matching alias when a collector is present', async () => {
      const service = makeService()
      service.getStructure.mockResolvedValue(completedStructure())
      service.listSections.mockResolvedValue({ extractionId: 'extraction-1', items: [makeSection()], nextCursor: null })
      const register = jest.fn()
      const { parts, collector } = makeUiParts()
      await run(
        service,
        { attachmentId: ATTACHMENT_ID },
        makeCtx(service, { uiParts: collector, citationCandidates: { register, declare: jest.fn() } }),
      )
      expect(parts).toHaveLength(0)
      expect(register).toHaveBeenCalledWith([
        expect.objectContaining({
          kind: 'attachment',
          ref: `${ATTACHMENT_ID}#sec:8.12`,
          aliases: ['66666666-6666-4666-8666-666666666666'],
        }),
      ])
    })

    it('caps emitted citations per call', async () => {
      const service = makeService()
      service.getStructure.mockResolvedValue(completedStructure())
      const total = AI_CITATIONS_MAX_PER_CALL + 5
      service.listSections.mockResolvedValue({
        extractionId: 'extraction-1',
        items: Array.from({ length: total }, (_, index) =>
          makeSection({ id: `s${index}`, anchorKey: `sec:${index}`, citationRef: `${ATTACHMENT_ID}#sec:${index}` }),
        ),
        nextCursor: null,
      })
      const { parts, collector } = makeUiParts()
      const result = await run(service, { attachmentId: ATTACHMENT_ID }, makeCtx(service, { uiParts: collector }))
      expect(result.items).toHaveLength(total)
      expect(parts[0].payload.citations).toHaveLength(AI_CITATIONS_MAX_PER_CALL)
      expectNoWrites(service)
    })

    it('links every citation to its own section page, never to the library root', async () => {
      const service = makeService()
      service.getStructure.mockResolvedValue(completedStructure())
      service.listSections.mockResolvedValue({
        extractionId: 'extraction-1',
        items: [makeSection({ anchorKey: ANCHOR_A, citationRef: `${ATTACHMENT_ID}#${ANCHOR_A}` })],
        nextCursor: null,
      })
      const { parts, collector } = makeUiParts()
      await run(service, { attachmentId: ATTACHMENT_ID }, makeCtx(service, { uiParts: collector }))
      const [citation] = parts[0].payload.citations
      expect(citation.href).not.toBe('/backend/storage/attachments')
      expect(citation.href).toBe(buildDocumentSectionHref(ATTACHMENT_ID, ANCHOR_A))
      expect(String(citation.href).startsWith('/') && !String(citation.href).startsWith('//')).toBe(true)
    })

    it('emits no citations for an outline call (includeText: false)', async () => {
      const service = makeService()
      service.getStructure.mockResolvedValue(completedStructure())
      service.listSections.mockResolvedValue({
        extractionId: 'extraction-1',
        items: [makeSection({ text: undefined, anchorKey: ANCHOR_A, citationRef: `${ATTACHMENT_ID}#${ANCHOR_A}` })],
        nextCursor: null,
      })
      const { parts, collector } = makeUiParts()
      const result = await run(
        service,
        { attachmentId: ATTACHMENT_ID, includeText: false },
        makeCtx(service, { uiParts: collector }),
      )
      expect(result.items).toHaveLength(1)
      expect(parts).toHaveLength(0)
    })

    it('emits no citations when no sections are returned', async () => {
      const service = makeService()
      service.getStructure.mockResolvedValue(completedStructure())
      service.listSections.mockResolvedValue({ extractionId: 'extraction-1', items: [], nextCursor: null })
      const { parts, collector } = makeUiParts()
      await run(service, { attachmentId: ATTACHMENT_ID }, makeCtx(service, { uiParts: collector }))
      expect(parts).toHaveLength(0)
    })

    it('emits no citations when the structure is not available', async () => {
      const service = makeService()
      service.getStructure.mockResolvedValue({ attachmentId: ATTACHMENT_ID, extraction: null, outline: [] })
      const { parts, collector } = makeUiParts()
      await run(service, { attachmentId: ATTACHMENT_ID }, makeCtx(service, { uiParts: collector }))
      expect(parts).toHaveLength(0)
    })
  })
})
