/**
 * Step 3.7 — Attachment-to-model conversion bridge.
 *
 * On `release/v0.9.x` the resolver fails closed (no attachment owner-access
 * checks on this line): every requested id is denied before any record or
 * storage read. The part-conversion helpers are covered unchanged.
 */

import type { AiAgentAcceptedMediaType } from '../ai-agent-definition'
import type { AiChatRequestContext } from '../attachment-bridge-types'

const findOneWithDecryptionMock = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryptionMock(...args),
}))

jest.mock('@open-mercato/core/modules/attachments/data/entities', () => ({
  Attachment: class AttachmentStub {},
}))

const resolveAttachmentAbsolutePathMock = jest.fn(
  (_partition: string, storagePath: string) => `/fake/root/${storagePath}`,
)

jest.mock('@open-mercato/core/modules/attachments/lib/storage', () => ({
  resolveAttachmentAbsolutePath: (...args: unknown[]) =>
    resolveAttachmentAbsolutePathMock(...(args as [string, string, string?])),
}))

const fsReadFileMock = jest.fn()
jest.mock('fs', () => {
  const actual = jest.requireActual('fs')
  return {
    ...actual,
    promises: {
      ...actual.promises,
      readFile: (...args: unknown[]) => fsReadFileMock(...args),
    },
  }
})

import {
  resolveAttachmentParts,
  resolveAttachmentPartsForAgent,
  attachmentPartsToUiFileParts,
  summarizeAttachmentPartsForPrompt,
  type AttachmentSigner,
} from '../attachment-parts'

jest.mock('@open-mercato/shared/lib/logger', () => {
  const mocked = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    child: jest.fn(),
  }
  mocked.child.mockImplementation(() => mocked)
  return { createLogger: jest.fn(() => mocked) }
})

const testLogger = jest
  .requireMock('@open-mercato/shared/lib/logger')
  .createLogger('test') as Record<'debug' | 'info' | 'warn' | 'error', jest.Mock>


function makeAuth(overrides: Partial<AiChatRequestContext> = {}): AiChatRequestContext {
  return {
    tenantId: 'tenant-1',
    organizationId: 'org-1',
    userId: 'user-1',
    features: [],
    isSuperAdmin: false,
    ...overrides,
  }
}

type RowOverrides = {
  id?: string
  fileName?: string
  mimeType?: string
  fileSize?: number
  storagePath?: string
  storageDriver?: string
  partitionCode?: string
  tenantId?: string | null
  organizationId?: string | null
  content?: string | null
  entityId?: string
}

function makeRow(overrides: RowOverrides = {}): Record<string, unknown> {
  return {
    id: 'att-1',
    entityId: 'attachments:attachment',
    fileName: 'file.bin',
    mimeType: 'application/octet-stream',
    fileSize: 1024,
    storagePath: 'path/to/file',
    storageDriver: 'local',
    partitionCode: 'default',
    tenantId: 'tenant-1',
    organizationId: 'org-1',
    content: null,
    ...overrides,
  }
}

function makeContainer(options?: { signer?: AttachmentSigner | null; omitEm?: boolean }) {
  const registry: Record<string, unknown> = {}
  if (!options?.omitEm) {
    registry.em = { __label: 'em-stub' }
  }
  if (options?.signer) {
    registry.attachmentSigner = options.signer
  }
  return {
    resolve: (key: string) => {
      if (!(key in registry)) {
        throw new Error(`resolve("${key}") not registered`)
      }
      return registry[key]
    },
  } as unknown as Parameters<typeof resolveAttachmentParts>[0]['container']
}

const AGENT = {
  id: 'customers.assistant',
  moduleId: 'customers',
  label: 'x',
  description: 'x',
  systemPrompt: 'x',
  allowedTools: [],
  acceptedMediaTypes: ['image', 'pdf'] as AiAgentAcceptedMediaType[],
}

function expectNoAttachmentRead() {
  expect(findOneWithDecryptionMock).not.toHaveBeenCalled()
  expect(resolveAttachmentAbsolutePathMock).not.toHaveBeenCalled()
  expect(fsReadFileMock).not.toHaveBeenCalled()
}

describe('resolveAttachmentParts — fail-closed without owner-access checks', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    findOneWithDecryptionMock.mockResolvedValue(makeRow({ mimeType: 'image/png', fileSize: 10 }))
    fsReadFileMock.mockResolvedValue(Buffer.from([1, 2, 3]))
  })

  it('denies a same-organization attachment without reading the record or its bytes', async () => {
    const parts = await resolveAttachmentParts({
      attachmentIds: ['att-1'],
      authContext: makeAuth(),
      container: makeContainer(),
    })

    expect(parts).toEqual([])
    expectNoAttachmentRead()
    expect(testLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining('Direct attachment reads are disabled'),
      expect.objectContaining({ attachmentCount: 1, tenantId: 'tenant-1', organizationId: 'org-1' }),
    )
  })

  it('denies super-admin callers too', async () => {
    const parts = await resolveAttachmentParts({
      attachmentIds: ['att-1', 'att-2'],
      authContext: makeAuth({ isSuperAdmin: true }),
      container: makeContainer(),
    })

    expect(parts).toEqual([])
    expectNoAttachmentRead()
  })

  it('denies tenant-wide callers (null org)', async () => {
    const parts = await resolveAttachmentParts({
      attachmentIds: ['att-1'],
      authContext: makeAuth({ organizationId: null }),
      container: makeContainer(),
    })

    expect(parts).toEqual([])
    expectNoAttachmentRead()
  })

  it('never mints a signed URL for a denied attachment', async () => {
    const sign = jest.fn(async () => 'https://signed.example/att-1')
    const parts = await resolveAttachmentParts({
      attachmentIds: ['att-1'],
      authContext: makeAuth(),
      container: makeContainer({ signer: { sign } }),
      maxInlineBytes: 1,
    })

    expect(parts).toEqual([])
    expect(sign).not.toHaveBeenCalled()
    expectNoAttachmentRead()
  })

  it('returns [] without logging when attachmentIds is empty', async () => {
    const parts = await resolveAttachmentParts({
      attachmentIds: [],
      authContext: makeAuth(),
      container: makeContainer(),
    })

    expect(parts).toEqual([])
    expect(testLogger.warn).not.toHaveBeenCalled()
  })
})

describe('resolveAttachmentPartsForAgent', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    findOneWithDecryptionMock.mockResolvedValue(makeRow({ mimeType: 'image/png', fileSize: 10 }))
  })

  it('denies attachments requested through an agent', async () => {
    const parts = await resolveAttachmentPartsForAgent({
      agent: AGENT,
      attachmentIds: ['att-1'],
      authContext: makeAuth(),
      container: makeContainer(),
    })

    expect(parts).toEqual([])
    expectNoAttachmentRead()
  })

  it('short-circuits when attachmentIds is undefined or empty', async () => {
    const noIds = await resolveAttachmentPartsForAgent({
      agent: AGENT,
      attachmentIds: undefined,
      authContext: makeAuth(),
      container: makeContainer(),
    })
    const emptyIds = await resolveAttachmentPartsForAgent({
      agent: AGENT,
      attachmentIds: [],
      authContext: makeAuth(),
      container: makeContainer(),
    })

    expect(noIds).toEqual([])
    expect(emptyIds).toEqual([])
    expect(testLogger.warn).not.toHaveBeenCalled()
  })
})

describe('attachmentPartsToUiFileParts', () => {
  it('emits a `type: file` part with a data URL for bytes sources', () => {
    const parts = attachmentPartsToUiFileParts([
      {
        attachmentId: 'a',
        fileName: 'photo.png',
        mediaType: 'image/png',
        source: 'bytes',
        data: new Uint8Array([1, 2, 3]),
      },
    ])
    expect(parts).toHaveLength(1)
    expect(parts[0].type).toBe('file')
    expect(parts[0].mediaType).toBe('image/png')
    expect(parts[0].filename).toBe('photo.png')
    expect(parts[0].url.startsWith('data:image/png;base64,')).toBe(true)
  })

  it('emits a `type: file` part with the raw URL for signed-url sources', () => {
    const parts = attachmentPartsToUiFileParts([
      {
        attachmentId: 'b',
        fileName: 'invoice.pdf',
        mediaType: 'application/pdf',
        source: 'signed-url',
        url: 'https://signed.example/invoice.pdf',
      },
    ])
    expect(parts).toHaveLength(1)
    expect(parts[0].url).toBe('https://signed.example/invoice.pdf')
  })

  it('drops text and metadata-only sources (surfaced via the system prompt instead)', () => {
    const parts = attachmentPartsToUiFileParts([
      { attachmentId: 'c', fileName: 'n.md', mediaType: 'text/markdown', source: 'text', textContent: 'hi' },
      { attachmentId: 'd', fileName: 'm.bin', mediaType: 'application/octet-stream', source: 'metadata-only' },
    ])
    expect(parts).toEqual([])
  })
})

describe('summarizeAttachmentPartsForPrompt', () => {
  it('returns null for empty inputs', () => {
    expect(summarizeAttachmentPartsForPrompt([])).toBeNull()
  })

  it('includes the extracted text for text sources', () => {
    const summary = summarizeAttachmentPartsForPrompt([
      {
        attachmentId: 'a',
        fileName: 'notes.md',
        mediaType: 'text/markdown',
        source: 'text',
        textContent: '# Notes',
      },
      {
        attachmentId: 'b',
        fileName: 'photo.png',
        mediaType: 'image/png',
        source: 'bytes',
      },
    ])
    expect(summary).toContain('[ATTACHMENTS]')
    expect(summary).toContain('notes.md')
    expect(summary).toContain('# Notes')
    expect(summary).toContain('photo.png')
  })
})
