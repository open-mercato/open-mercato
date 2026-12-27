/**
 * Step 3.7 — Attachment-to-model conversion bridge.
 *
 * Covers the four source kinds (`bytes`, `signed-url`, `text`,
 * `metadata-only`), the agent `acceptedMediaTypes` whitelist, the cross-
 * tenant drop, and the unavailable-service graceful skip required by the
 * Step brief.
 */

import type { AiAgentAcceptedMediaType } from '../ai-agent-definition'
import type { AiChatRequestContext } from '../attachment-bridge-types'
import { Attachment } from '@open-mercato/core/modules/attachments/data/entities'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'

const findOneWithDecryptionMock = jest.fn()
const resolveAiToolScopeMock = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryptionMock(...args),
  findWithDecryption: jest.fn(async (em: unknown, entity: unknown, where: { id: { $in: string[] } }, ...rest: unknown[]) =>
    Promise.all((where.id?.$in ?? []).map(id => findOneWithDecryptionMock(em, entity, { ...where, id }, ...rest)))),
}))

jest.mock('@open-mercato/core/modules/directory/utils/aiToolScope', () => ({
  resolveAiToolScope: (...args: unknown[]) => resolveAiToolScopeMock(...args),
}))

jest.mock('@open-mercato/core/modules/attachments/data/entities', () => ({
  Attachment: class AttachmentStub {},
  AttachmentPartition: class AttachmentPartition {},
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

function makeContainer(options?: {
  signer?: AttachmentSigner | null
  omitEm?: boolean
  storageDriverFactory?: Record<string, unknown> | null
}) {
  const registry: Record<string, unknown> = {}
  if (!options?.omitEm) {
    registry.em = { __label: 'em-stub', find: async () => [] }
  }
  if (options?.signer) {
    registry.attachmentSigner = options.signer
  }
  if (options?.storageDriverFactory) {
    registry.storageDriverFactory = options.storageDriverFactory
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

describe('resolveAttachmentParts — source classification', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    jest.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    ;(console.warn as jest.Mock).mockRestore?.()
  })

  it('emits `bytes` for small images (inline fits under the threshold)', async () => {
    findOneWithDecryptionMock.mockResolvedValueOnce(
      makeRow({ id: 'img-1', fileName: 'photo.jpg', mimeType: 'image/jpeg', fileSize: 512 }),
    )
    fsReadFileMock.mockResolvedValueOnce(Buffer.from([1, 2, 3, 4]))

    const parts = await resolveAttachmentParts({
      attachmentIds: ['img-1'],
      authContext: makeAuth(),
      container: makeContainer(),
    })

    expect(parts).toHaveLength(1)
    expect(parts[0].source).toBe('bytes')
    expect(parts[0].attachmentId).toBe('img-1')
    expect(parts[0].mediaType).toBe('image/jpeg')
    expect(parts[0].data).toBeInstanceOf(Uint8Array)
    expect(Array.from(parts[0].data as Uint8Array)).toEqual([1, 2, 3, 4])
  })

  it('emits `signed-url` for oversized images when the container provides an attachmentSigner', async () => {
    findOneWithDecryptionMock.mockResolvedValueOnce(
      makeRow({ id: 'img-2', fileName: 'huge.png', mimeType: 'image/png', fileSize: 50 * 1024 * 1024 }),
    )
    const signer: AttachmentSigner = {
      sign: jest.fn(async () => 'https://signed.example/huge.png?sig=abc'),
    }

    const parts = await resolveAttachmentParts({
      attachmentIds: ['img-2'],
      authContext: makeAuth(),
      container: makeContainer({ signer }),
    })

    expect(signer.sign).toHaveBeenCalledWith(
      expect.objectContaining({ attachmentId: 'img-2', mediaType: 'image/png' }),
    )
    expect(parts).toHaveLength(1)
    expect(parts[0].source).toBe('signed-url')
    expect(parts[0].url).toBe('https://signed.example/huge.png?sig=abc')
    expect(fsReadFileMock).not.toHaveBeenCalled()
  })

  it('emits `text` for text-like files with extracted content', async () => {
    findOneWithDecryptionMock.mockResolvedValueOnce(
      makeRow({
        id: 'txt-1',
        fileName: 'notes.md',
        mimeType: 'text/markdown',
        fileSize: 42,
        content: '# Notes\n- bullet a\n- bullet b',
      }),
    )

    const parts = await resolveAttachmentParts({
      attachmentIds: ['txt-1'],
      authContext: makeAuth(),
      container: makeContainer(),
    })

    expect(parts).toHaveLength(1)
    expect(parts[0].source).toBe('text')
    expect(parts[0].textContent).toContain('bullet a')
    // text branch MUST NOT read bytes from disk
    expect(fsReadFileMock).not.toHaveBeenCalled()
  })

  it('emits `metadata-only` for generic binary files without extracted text', async () => {
    findOneWithDecryptionMock.mockResolvedValueOnce(
      makeRow({
        id: 'bin-1',
        fileName: 'archive.zip',
        mimeType: 'application/zip',
        fileSize: 9999,
        content: null,
      }),
    )

    const parts = await resolveAttachmentParts({
      attachmentIds: ['bin-1'],
      authContext: makeAuth(),
      container: makeContainer(),
    })

    expect(parts).toHaveLength(1)
    expect(parts[0].source).toBe('metadata-only')
    expect(parts[0].data).toBeUndefined()
    expect(parts[0].textContent).toBeUndefined()
    expect(parts[0].url).toBeUndefined()
  })

  it('downgrades images to `metadata-only` when disk read fails and no signer is configured', async () => {
    findOneWithDecryptionMock.mockResolvedValueOnce(
      makeRow({ id: 'img-3', fileName: 'bad.jpg', mimeType: 'image/jpeg', fileSize: 256 }),
    )
    fsReadFileMock.mockRejectedValueOnce(new Error('ENOENT'))

    const parts = await resolveAttachmentParts({
      attachmentIds: ['img-3'],
      authContext: makeAuth(),
      container: makeContainer(),
    })

    expect(parts).toHaveLength(1)
    expect(parts[0].source).toBe('metadata-only')
  })

  it('reads image/PDF bytes via storageDriverFactory.resolveForAttachmentRecord when registered in container', async () => {
    findOneWithDecryptionMock.mockResolvedValueOnce(
      makeRow({
        id: 'img-cloud',
        fileName: 'receipt.png',
        mimeType: 'image/png',
        fileSize: 128,
        partitionCode: 'private',
        storageDriver: 'gcs',
        storagePath: 'private/org_org-1/tenant_tenant-1/receipt.png',
      }),
    )
    const read = jest.fn(async () => ({ buffer: Buffer.from([9, 8, 7]) }))
    const resolveForAttachmentRecord = jest.fn(async () => ({ key: 'gcs', read }))
    const resolveForPartition = jest.fn()

    const parts = await resolveAttachmentParts({
      attachmentIds: ['img-cloud'],
      authContext: makeAuth(),
      container: makeContainer({
        storageDriverFactory: { resolveForAttachmentRecord, resolveForPartition },
      }),
    })

    expect(resolveForAttachmentRecord).toHaveBeenCalledWith(
      { partitionCode: 'private', storageDriver: 'gcs' },
      { tenantId: 'tenant-1', organizationId: 'org-1' },
    )
    expect(resolveForPartition).not.toHaveBeenCalled()
    expect(read).toHaveBeenCalledWith('private', 'private/org_org-1/tenant_tenant-1/receipt.png')
    expect(fsReadFileMock).not.toHaveBeenCalled()
    expect(parts).toHaveLength(1)
    expect(parts[0].source).toBe('bytes')
    expect(Array.from(parts[0].data as Uint8Array)).toEqual([9, 8, 7])
  })

  it('degrades cleanly to metadata-only when storageDriverFactory reports object_not_found', async () => {
    const { StorageDriverError } = await import('@open-mercato/shared/lib/storage/storage-driver')
    findOneWithDecryptionMock.mockResolvedValueOnce(
      makeRow({
        id: 'img-missing',
        fileName: 'gone.jpg',
        mimeType: 'image/jpeg',
        fileSize: 128,
        storageDriver: 'azure-blob',
      }),
    )
    const resolveForAttachmentRecord = jest.fn(async () => ({
      key: 'azure-blob',
      read: jest.fn(async () => {
        throw new StorageDriverError('object_not_found', 'BlobNotFound')
      }),
    }))

    const parts = await resolveAttachmentParts({
      attachmentIds: ['img-missing'],
      authContext: makeAuth(),
      container: makeContainer({
        storageDriverFactory: { resolveForAttachmentRecord, resolveForPartition: jest.fn() },
      }),
    })

    expect(parts).toHaveLength(1)
    expect(parts[0].source).toBe('metadata-only')
  })
})

describe('resolveAttachmentParts — acceptedMediaTypes whitelist', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    jest.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    ;(console.warn as jest.Mock).mockRestore?.()
  })

  it('drops parts whose classified type is not in the agent whitelist', async () => {
    findOneWithDecryptionMock
      .mockResolvedValueOnce(
        makeRow({ id: 'img-1', fileName: 'photo.jpg', mimeType: 'image/jpeg', fileSize: 128 }),
      )
      .mockResolvedValueOnce(
        makeRow({ id: 'pdf-1', fileName: 'invoice.pdf', mimeType: 'application/pdf', fileSize: 256 }),
      )
      .mockResolvedValueOnce(
        makeRow({ id: 'bin-1', fileName: 'archive.zip', mimeType: 'application/zip', fileSize: 999 }),
      )
    fsReadFileMock
      .mockResolvedValueOnce(Buffer.from([1, 2]))
      .mockResolvedValueOnce(Buffer.from([3, 4]))

    const acceptedMediaTypes: AiAgentAcceptedMediaType[] = ['image', 'pdf']
    const parts = await resolveAttachmentParts({
      attachmentIds: ['img-1', 'pdf-1', 'bin-1'],
      authContext: makeAuth(),
      acceptedMediaTypes,
      container: makeContainer(),
    })

    expect(parts.map((part) => part.attachmentId)).toEqual(['img-1', 'pdf-1'])
    expect(testLogger.warn).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ attachmentId: 'bin-1' }),
    )
  })

  it('omits the whitelist filter entirely when acceptedMediaTypes is undefined', async () => {
    findOneWithDecryptionMock
      .mockResolvedValueOnce(
        makeRow({ id: 'bin-1', fileName: 'archive.zip', mimeType: 'application/zip', fileSize: 999 }),
      )

    const parts = await resolveAttachmentParts({
      attachmentIds: ['bin-1'],
      authContext: makeAuth(),
      container: makeContainer(),
    })

    expect(parts).toHaveLength(1)
    expect(parts[0].attachmentId).toBe('bin-1')
  })
})

describe('resolveAttachmentParts — tenant / org scope enforcement', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    jest.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    ;(console.warn as jest.Mock).mockRestore?.()
  })

  it('drops records that belong to a different tenant (non super-admin)', async () => {
    findOneWithDecryptionMock.mockResolvedValueOnce(
      makeRow({
        id: 'cross-1',
        tenantId: 'tenant-OTHER',
        organizationId: 'org-OTHER',
        mimeType: 'image/png',
        fileSize: 64,
      }),
    )

    const parts = await resolveAttachmentParts({
      attachmentIds: ['cross-1'],
      authContext: makeAuth({ tenantId: 'tenant-1', organizationId: 'org-1' }),
      container: makeContainer(),
    })

    expect(parts).toEqual([])
    expect(fsReadFileMock).not.toHaveBeenCalled()
    expect(testLogger.warn).toHaveBeenCalledWith(expect.stringContaining('out of scope'), expect.anything())
  })

  it('lets super-admin callers through regardless of tenant scope', async () => {
    findOneWithDecryptionMock.mockResolvedValueOnce(
      makeRow({
        id: 'cross-2',
        tenantId: 'tenant-OTHER',
        organizationId: 'org-OTHER',
        mimeType: 'application/zip',
        fileSize: 64,
        content: null,
      }),
    )

    const parts = await resolveAttachmentParts({
      attachmentIds: ['cross-2'],
      authContext: makeAuth({ isSuperAdmin: true }),
      container: makeContainer(),
    })

    expect(parts).toHaveLength(1)
    expect(parts[0].attachmentId).toBe('cross-2')
  })

  it('drops ids that do not resolve to a record', async () => {
    findOneWithDecryptionMock.mockResolvedValueOnce(null)

    const parts = await resolveAttachmentParts({
      attachmentIds: ['missing-1'],
      authContext: makeAuth(),
      container: makeContainer(),
    })

    expect(parts).toEqual([])
    expect(testLogger.warn).toHaveBeenCalledWith(expect.stringContaining('not found'), expect.anything())
  })

  // Regression for #2663 — null-scoped rows used to bypass the tenant check via
  // a truthiness short-circuit and leak into the caller's LLM context.
  it('drops a null-tenant (global) record for a non super-admin caller', async () => {
    findOneWithDecryptionMock.mockResolvedValueOnce(
      makeRow({
        id: 'null-tenant-1',
        tenantId: null,
        organizationId: null,
        mimeType: 'image/png',
        fileSize: 64,
        content: 'secret OCR text',
      }),
    )

    const parts = await resolveAttachmentParts({
      attachmentIds: ['null-tenant-1'],
      authContext: makeAuth({ tenantId: 'tenant-1', organizationId: 'org-1' }),
      container: makeContainer(),
    })

    expect(parts).toEqual([])
    expect(fsReadFileMock).not.toHaveBeenCalled()
    expect(testLogger.warn).toHaveBeenCalledWith(expect.stringContaining('out of scope'), expect.anything())
  })

  // Regression for #2663 — `tenantId='X', organizationId=null` used to be
  // readable by every org within tenant X.
  it('drops a null-org record in the caller tenant for an org-scoped caller', async () => {
    findOneWithDecryptionMock.mockResolvedValueOnce(
      makeRow({
        id: 'null-org-1',
        tenantId: 'tenant-1',
        organizationId: null,
        mimeType: 'image/png',
        fileSize: 64,
      }),
    )

    const parts = await resolveAttachmentParts({
      attachmentIds: ['null-org-1'],
      authContext: makeAuth({ tenantId: 'tenant-1', organizationId: 'org-1' }),
      container: makeContainer(),
    })

    expect(parts).toEqual([])
    expect(testLogger.warn).toHaveBeenCalledWith(expect.stringContaining('out of scope'), expect.anything())
  })

  it('lets a verified tenant-wide caller (null org) read any org within its tenant', async () => {
    resolveAiToolScopeMock.mockResolvedValueOnce({
      tenantId: 'tenant-1',
      organizationId: null,
      organizationIds: undefined,
      denyAll: false,
      where: { tenantId: 'tenant-1' },
    })
    findOneWithDecryptionMock.mockResolvedValueOnce(
      makeRow({
        id: 'same-tenant-other-org',
        tenantId: 'tenant-1',
        organizationId: 'org-OTHER',
        mimeType: 'application/zip',
        fileSize: 64,
        content: null,
      }),
    )

    const parts = await resolveAttachmentParts({
      attachmentIds: ['same-tenant-other-org'],
      authContext: makeAuth({ tenantId: 'tenant-1', organizationId: null }),
      container: makeContainer(),
    })

    expect(parts).toHaveLength(1)
    expect(parts[0].attachmentId).toBe('same-tenant-other-org')
  })

  // Regression for #13997 — org-less API key limited to org B must not load org A's attachment.
  it('drops attachments from disallowed organizations for an org-less API key limited to specific orgs (#13997)', async () => {
    resolveAiToolScopeMock.mockResolvedValueOnce({
      tenantId: 'tenant-1',
      organizationId: null,
      organizationIds: ['org-B'],
      denyAll: false,
      where: { tenantId: 'tenant-1', organizationId: { $in: ['org-B'] } },
    })
    findOneWithDecryptionMock.mockResolvedValueOnce(
      makeRow({
        id: 'org-a-secret',
        tenantId: 'tenant-1',
        organizationId: 'org-A',
        mimeType: 'text/plain',
        fileSize: 64,
        content: 'top secret from org A',
      }),
    )

    const parts = await resolveAttachmentParts({
      attachmentIds: ['org-a-secret'],
      authContext: makeAuth({
        tenantId: 'tenant-1',
        organizationId: null,
        userId: 'api_key:key-1',
        principalApiKeyId: 'key-1',
      }),
      container: makeContainer(),
    })

    expect(resolveAiToolScopeMock).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: 'tenant-1',
        organizationId: null,
        userId: 'api_key:key-1',
        principalApiKeyId: 'key-1',
      }),
    )
    const whereArg = findOneWithDecryptionMock.mock.calls[0][2]
    expect(whereArg).toEqual({
      id: 'org-a-secret',
      tenantId: 'tenant-1',
      organizationId: { $in: ['org-B'] },
    })
    expect(parts).toEqual([])
    expect(fsReadFileMock).not.toHaveBeenCalled()
    expect(testLogger.warn).toHaveBeenCalledWith(expect.stringContaining('out of scope'), expect.anything())
  })

  it('allows attachments from an authorized organization for an org-less API key (#13997)', async () => {
    resolveAiToolScopeMock.mockResolvedValueOnce({
      tenantId: 'tenant-1',
      organizationId: null,
      organizationIds: ['org-B'],
      denyAll: false,
      where: { tenantId: 'tenant-1', organizationId: { $in: ['org-B'] } },
    })
    findOneWithDecryptionMock.mockResolvedValueOnce(
      makeRow({
        id: 'org-b-file',
        tenantId: 'tenant-1',
        organizationId: 'org-B',
        mimeType: 'text/plain',
        fileSize: 64,
        content: 'allowed text from org B',
      }),
    )

    const parts = await resolveAttachmentParts({
      attachmentIds: ['org-b-file'],
      authContext: makeAuth({
        tenantId: 'tenant-1',
        organizationId: null,
        userId: 'api_key:key-1',
        principalApiKeyId: 'key-1',
      }),
      container: makeContainer(),
    })

    expect(parts).toHaveLength(1)
    expect(parts[0].attachmentId).toBe('org-b-file')
    expect(parts[0].textContent).toBe('allowed text from org B')
  })

  it('drops null-org attachments for an org-less caller restricted to specific organizations (#13997)', async () => {
    findOneWithDecryptionMock.mockResolvedValueOnce(
      makeRow({
        id: 'null-org-row',
        tenantId: 'tenant-1',
        organizationId: null,
        mimeType: 'text/plain',
        fileSize: 32,
        content: 'unscoped org content',
      }),
    )

    const parts = await resolveAttachmentParts({
      attachmentIds: ['null-org-row'],
      authContext: makeAuth({
        tenantId: 'tenant-1',
        organizationId: null,
        allowedOrganizationIds: ['org-B'],
      }),
      container: makeContainer(),
    })

    expect(resolveAiToolScopeMock).not.toHaveBeenCalled()
    expect(parts).toEqual([])
  })

  it('fails closed when resolveAiToolScope returns denyAll or throws for an org-less caller (#13997)', async () => {
    resolveAiToolScopeMock.mockResolvedValueOnce({
      tenantId: 'tenant-1',
      organizationId: null,
      organizationIds: [],
      denyAll: true,
      where: { tenantId: 'tenant-1', organizationId: { $in: [] } },
    })

    const denied = await resolveAttachmentParts({
      attachmentIds: ['att-1'],
      authContext: makeAuth({ tenantId: 'tenant-1', organizationId: null }),
      container: makeContainer(),
    })
    expect(denied).toEqual([])
    expect(findOneWithDecryptionMock).not.toHaveBeenCalled()

    resolveAiToolScopeMock.mockRejectedValueOnce(new Error('rbac unavailable'))
    const errored = await resolveAttachmentParts({
      attachmentIds: ['att-2'],
      authContext: makeAuth({ tenantId: 'tenant-1', organizationId: null }),
      container: makeContainer(),
    })
    expect(errored).toEqual([])
    expect(findOneWithDecryptionMock).not.toHaveBeenCalled()
  })

  it('applies the organization allowlist to one deduplicated batch and rechecks every returned row', async () => {
    findOneWithDecryptionMock
      .mockResolvedValueOnce(makeRow({ id: 'org-a-file', organizationId: 'org-A', mimeType: 'image/png' }))
      .mockResolvedValueOnce(makeRow({ id: 'org-b-file', organizationId: 'org-B', mimeType: 'text/plain', content: 'allowed' }))

    const parts = await resolveAttachmentParts({
      attachmentIds: ['org-a-file', 'org-b-file', 'org-b-file'],
      authContext: makeAuth({ organizationId: null, allowedOrganizationIds: ['org-B'] }),
      container: makeContainer(),
    })

    const batches = jest.mocked(findWithDecryption).mock.calls.filter(([, entity]) => entity === Attachment)
    expect(batches).toHaveLength(1)
    expect(batches[0][2]).toEqual({
      id: { $in: ['org-a-file', 'org-b-file'] },
      tenantId: 'tenant-1',
      organizationId: { $in: ['org-B'] },
    })
    expect(parts).toMatchObject([{ attachmentId: 'org-b-file', textContent: 'allowed' }])
    expect(fsReadFileMock).not.toHaveBeenCalled()
  })

  it('honors pre-resolved allowedOrganizationIds without re-calling resolveAiToolScope', async () => {
    findOneWithDecryptionMock.mockResolvedValueOnce(
      makeRow({ id: 'org-b-pre', tenantId: 'tenant-1', organizationId: 'org-B', fileSize: 0 }),
    )

    const parts = await resolveAttachmentParts({
      attachmentIds: ['org-b-pre'],
      authContext: makeAuth({
        tenantId: 'tenant-1',
        organizationId: null,
        allowedOrganizationIds: ['org-B'],
      }),
      container: makeContainer(),
    })

    expect(resolveAiToolScopeMock).not.toHaveBeenCalled()
    expect(findOneWithDecryptionMock.mock.calls[0][2]).toEqual({
      id: 'org-b-pre',
      tenantId: 'tenant-1',
      organizationId: { $in: ['org-B'] },
    })
    expect(parts).toHaveLength(1)
  })

  it('scopes the ORM query by tenant + org for a non super-admin caller', async () => {
    findOneWithDecryptionMock.mockResolvedValueOnce(makeRow({ id: 'att-scope-1', fileSize: 0 }))

    await resolveAttachmentParts({
      attachmentIds: ['att-scope-1'],
      authContext: makeAuth({ tenantId: 'tenant-1', organizationId: 'org-1' }),
      container: makeContainer(),
    })

    const whereArg = findOneWithDecryptionMock.mock.calls[0][2]
    expect(whereArg).toEqual({ id: 'att-scope-1', tenantId: 'tenant-1', organizationId: 'org-1' })
  })

  it('omits org from the ORM query for a verified tenant-wide caller (null org)', async () => {
    findOneWithDecryptionMock.mockResolvedValueOnce(makeRow({ id: 'att-scope-2', fileSize: 0 }))

    await resolveAttachmentParts({
      attachmentIds: ['att-scope-2'],
      authContext: makeAuth({
        tenantId: 'tenant-1',
        organizationId: null,
        allowedOrganizationIds: null,
      }),
      container: makeContainer(),
    })

    const whereArg = findOneWithDecryptionMock.mock.calls[0][2]
    expect(whereArg).toEqual({ id: 'att-scope-2', tenantId: 'tenant-1' })
    expect(whereArg).not.toHaveProperty('organizationId')
  })

  it('does not scope the ORM query for super-admin callers', async () => {
    findOneWithDecryptionMock.mockResolvedValueOnce(
      makeRow({ id: 'att-scope-3', tenantId: 'tenant-OTHER', organizationId: 'org-OTHER', fileSize: 0 }),
    )

    await resolveAttachmentParts({
      attachmentIds: ['att-scope-3'],
      authContext: makeAuth({ isSuperAdmin: true }),
      container: makeContainer(),
    })

    const whereArg = findOneWithDecryptionMock.mock.calls[0][2]
    expect(whereArg).toEqual({ id: 'att-scope-3' })
  })
})

describe('resolveAttachmentParts — unavailable service graceful skip', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    jest.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    ;(console.warn as jest.Mock).mockRestore?.()
  })

  it('returns [] without throwing when no container is provided', async () => {
    const parts = await resolveAttachmentParts({
      attachmentIds: ['att-1'],
      authContext: makeAuth(),
    })

    expect(parts).toEqual([])
    expect(findOneWithDecryptionMock).not.toHaveBeenCalled()
    expect(testLogger.warn).toHaveBeenCalledWith(expect.stringContaining('without a DI container'))
  })

  it('returns [] without throwing when the container cannot resolve `em`', async () => {
    const parts = await resolveAttachmentParts({
      attachmentIds: ['att-1'],
      authContext: makeAuth(),
      container: makeContainer({ omitEm: true }),
    })

    expect(parts).toEqual([])
    expect(findOneWithDecryptionMock).not.toHaveBeenCalled()
  })

  it('returns [] without throwing when attachmentIds is empty', async () => {
    const parts = await resolveAttachmentParts({
      attachmentIds: [],
      authContext: makeAuth(),
      container: makeContainer(),
    })
    expect(parts).toEqual([])
    expect(findOneWithDecryptionMock).not.toHaveBeenCalled()
  })
})

describe('resolveAttachmentPartsForAgent', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    jest.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    ;(console.warn as jest.Mock).mockRestore?.()
  })

  it('threads the agent acceptedMediaTypes into the resolver', async () => {
    findOneWithDecryptionMock.mockResolvedValueOnce(
      makeRow({ id: 'bin-2', fileName: 'x.zip', mimeType: 'application/zip', fileSize: 1 }),
    )

    const parts = await resolveAttachmentPartsForAgent({
      agent: {
        id: 'customers.assistant',
        moduleId: 'customers',
        label: 'x',
        description: 'x',
        systemPrompt: 'x',
        allowedTools: [],
        acceptedMediaTypes: ['image', 'pdf'],
      },
      attachmentIds: ['bin-2'],
      authContext: makeAuth(),
      container: makeContainer(),
    })

    expect(parts).toEqual([])
  })

  it('short-circuits when attachmentIds is undefined or empty', async () => {
    const noIds = await resolveAttachmentPartsForAgent({
      agent: {
        id: 'a.b',
        moduleId: 'a',
        label: 'x',
        description: 'x',
        systemPrompt: 'x',
        allowedTools: [],
      },
      attachmentIds: undefined,
      authContext: makeAuth(),
      container: makeContainer(),
    })
    expect(noIds).toEqual([])

    const emptyIds = await resolveAttachmentPartsForAgent({
      agent: {
        id: 'a.b',
        moduleId: 'a',
        label: 'x',
        description: 'x',
        systemPrompt: 'x',
        allowedTools: [],
      },
      attachmentIds: [],
      authContext: makeAuth(),
      container: makeContainer(),
    })
    expect(emptyIds).toEqual([])
    expect(findOneWithDecryptionMock).not.toHaveBeenCalled()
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
