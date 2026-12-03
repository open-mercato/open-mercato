/**
 * Step 3.13 — Phase 1 WS-C integration tests (attachment bridge).
 *
 * On `release/v0.9.x` the Step 3.7 attachment-to-model bridge fails closed:
 * the attachment owner-access checks (#6726 / #10762) are not on this line, so
 * every attachment id — own-tenant or foreign — is denied before any record or
 * storage read, no signed URL is minted, and the denial log never names a
 * foreign tenant or organization.
 *
 * The underlying `resolveAttachmentParts` implementation is unit-tested in
 * `packages/ai-assistant/src/modules/ai_assistant/lib/__tests__/
 * attachment-parts.test.ts`. This integration suite re-exercises the bridge
 * through higher-level fixtures that mimic how the chat dispatcher calls it
 * (two tenants, a signer slot, a real-ish attachment row shape).
 */

import type { AiChatRequestContext } from '../../lib/attachment-bridge-types'
import type { AttachmentSigner } from '../../lib/attachment-parts'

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

import { resolveAttachmentParts } from '../../lib/attachment-parts'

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


type AttachmentRowOverrides = {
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

function makeRow(overrides: AttachmentRowOverrides = {}): Record<string, unknown> {
  return {
    id: 'attachment-1',
    entityId: 'attachments:attachment',
    fileName: 'file.bin',
    mimeType: 'application/octet-stream',
    fileSize: 1024,
    storagePath: 'path/to/file',
    storageDriver: 'local',
    partitionCode: 'default',
    tenantId: 'tenant-a',
    organizationId: 'org-a',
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
    resolve: jest.fn((name: string) => {
      if (!(name in registry)) {
        throw new Error(`Unknown registration: ${name}`)
      }
      return registry[name] as never
    }),
  } as unknown as Parameters<typeof resolveAttachmentParts>[0]['container']
}

function makeAuth(overrides: Partial<AiChatRequestContext> = {}): AiChatRequestContext {
  return {
    tenantId: 'tenant-a',
    organizationId: 'org-a',
    userId: 'user-a',
    features: [],
    isSuperAdmin: false,
    ...overrides,
  }
}

describe('WS-C integration — attachment bridge', () => {
  let warnSpy: jest.Mock

  beforeEach(() => {
    jest.clearAllMocks()
    warnSpy = testLogger.warn
    warnSpy.mockClear()
  })

  afterEach(() => {
    warnSpy.mockRestore()
  })

  it('denies own-tenant and cross-tenant attachments without reading them or leaking foreign metadata', async () => {
    findOneWithDecryptionMock.mockImplementation(
      async (_em: unknown, _entity: unknown, where: Record<string, unknown>) => {
        if (where.id === 'own-attachment') {
          return makeRow({ id: 'own-attachment', tenantId: 'tenant-a', organizationId: 'org-a' })
        }
        if (where.id === 'foreign-attachment') {
          return makeRow({ id: 'foreign-attachment', tenantId: 'tenant-b', organizationId: 'org-b', mimeType: 'image/png' })
        }
        return null
      },
    )
    fsReadFileMock.mockResolvedValue(Buffer.from([1, 2, 3]))

    const parts = await resolveAttachmentParts({
      attachmentIds: ['own-attachment', 'foreign-attachment', 'not-found'],
      authContext: makeAuth(),
      container: makeContainer(),
    })

    expect(parts).toEqual([])
    expect(findOneWithDecryptionMock).not.toHaveBeenCalled()
    expect(fsReadFileMock).not.toHaveBeenCalled()

    const warnCalls = warnSpy.mock.calls.map((call) => call.map((arg: unknown) => (typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' '))
    expect(warnCalls.length).toBeGreaterThan(0)
    for (const message of warnCalls) {
      expect(message).not.toMatch(/tenant-b/)
      expect(message).not.toMatch(/org-b/)
    }
  })

  it('never signs a URL for a denied oversized image', async () => {
    findOneWithDecryptionMock.mockResolvedValue(
      makeRow({ id: 'huge-image', mimeType: 'image/png', fileSize: 8 * 1024 * 1024 }),
    )
    const signer: AttachmentSigner = {
      sign: jest.fn().mockResolvedValue('https://example.com/signed/huge-image'),
    }

    const parts = await resolveAttachmentParts({
      attachmentIds: ['huge-image'],
      authContext: makeAuth(),
      container: makeContainer({ signer }),
    })

    expect(parts).toEqual([])
    expect(signer.sign).not.toHaveBeenCalled()
    expect(findOneWithDecryptionMock).not.toHaveBeenCalled()
  })

  it('missing DI container returns [] with a warn and never throws', async () => {
    const parts = await resolveAttachmentParts({
      attachmentIds: ['any-id'],
      authContext: makeAuth(),
    })
    expect(parts).toEqual([])
    expect(warnSpy).toHaveBeenCalled()
  })
})
