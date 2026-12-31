import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import type { AwilixContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { Attachment, AttachmentPartition } from '../../data/entities'
import { DefaultAttachmentService, supportsBoundedStreamRead } from '../attachment-service'
import { createAttachmentAccessContext } from '../access-runner'
import { registerAttachmentAccessResolvers } from '../access-registry'
import type { AttachmentAccessResolverEntry } from '../access-types'
import { LegacyPublicStorageDriver } from '../drivers/legacyPublicDriver'
import { AttachmentStorageConfigurationError } from '../drivers/storageValidation'
import type { StorageDriverFactory } from '../drivers'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: async (em: { findOne: (...args: unknown[]) => unknown }, ...args: unknown[]) =>
    em.findOne(...args),
  findWithDecryption: async (em: { find: (...args: unknown[]) => unknown }, ...args: unknown[]) =>
    em.find(...args),
}))

jest.mock('../parent-entity-access', () => ({
  primeAttachmentParentFeatures: jest.fn(async () => undefined),
  mapAttachmentActionToParentAction: jest.fn(() => 'view'),
  evaluateAttachmentParentEntityAccess: jest.fn(async () => ({ ok: true })),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ t: (key: string, fallback?: string) => fallback ?? key }),
}))

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const OTHER_TENANT_ID = '99999999-9999-4999-8999-999999999999'
const OTHER_ORG_ID = '88888888-8888-4888-8888-888888888888'
const ATT_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const ATT_2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const ATT_3 = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'

function makePartition(overrides: Partial<AttachmentPartition> = {}): AttachmentPartition {
  return {
    code: 'privateAttachments',
    storageDriver: 'local',
    configJson: null,
    isPublic: false,
    tenantId: null,
    organizationId: null,
    accessResolverRequirements: [],
    ...overrides,
  } as AttachmentPartition
}

function makeAttachment(overrides: Partial<Attachment> = {}): Attachment {
  return {
    id: ATT_1,
    entityId: 'customers:person',
    recordId: 'rec-1',
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    partitionCode: 'privateAttachments',
    storageDriver: 'local',
    storagePath: 'org_1/tenant_1/file.txt',
    storageMetadata: {},
    fileName: 'file.txt',
    mimeType: 'text/plain',
    fileSize: 5,
    ...overrides,
  } as Attachment
}

function createAuth(overrides: Record<string, unknown> = {}): NonNullable<AuthContext> {
  return {
    sub: 'user-1',
    userId: 'user-1',
    tenantId: TENANT_ID,
    orgId: ORG_ID,
    roles: [],
    isSuperAdmin: false,
    ...overrides,
  } as unknown as NonNullable<AuthContext>
}

function makeHarness(options: {
  attachments?: Attachment[]
  partitions?: AttachmentPartition[]
  userFeatures?: string[]
  isSuperAdmin?: boolean
  organizations?: string[] | null
  rbacDelayMs?: number
  withoutAccessContext?: boolean
  driver?: Record<string, unknown>
} = {}) {
  const attachments = options.attachments ?? [makeAttachment()]
  const partitions = options.partitions ?? [makePartition()]
  const userFeatures = options.userFeatures ?? ['attachments.view']
  const isSuperAdmin = options.isSuperAdmin ?? false
  const organizations = options.organizations === undefined ? [ORG_ID] : options.organizations

  const rbacService = {
    loadAcl: jest.fn(async () => {
      if (options.rbacDelayMs) {
        await new Promise((resolve) => setTimeout(resolve, options.rbacDelayMs))
      }
      return { isSuperAdmin, organizations }
    }),
    getEffectiveFeatures: jest.fn(async () => userFeatures),
  }

  const em = {
    findOne: jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
      if (entity === AttachmentPartition) {
        return partitions.find((p) => p.code === where.code) ?? null
      }
      if (entity === Attachment) {
        return (
          attachments.find(
            (row) =>
              row.id === where.id &&
              row.tenantId === where.tenantId &&
              row.organizationId === where.organizationId,
          ) ?? null
        )
      }
      return null
    }),
    find: jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
      if (entity === AttachmentPartition) {
        const codes = (where.code as { $in?: string[] })?.$in
        if (codes) return partitions.filter((p) => codes.includes(p.code))
        return partitions
      }
      if (entity === Attachment) {
        const ids = (where.id as { $in?: string[] })?.$in ?? []
        return attachments.filter(
          (row) =>
            ids.includes(row.id) &&
            row.tenantId === where.tenantId &&
            row.organizationId === where.organizationId,
        )
      }
      return []
    }),
    flush: jest.fn(async () => undefined),
  }

  const container = {
    resolve: jest.fn((name: string) => {
      if (name === 'rbacService') return rbacService
      if (name === 'em') return em
      throw new Error(`unexpected resolve: ${name}`)
    }),
  } as unknown as AwilixContainer

  const driver: Record<string, unknown> = options.driver ?? {
    key: 'local',
    read: jest.fn(async () => ({ buffer: Buffer.from('hello') })),
    readStream: jest.fn(async () => Readable.from([Buffer.from('hello')])),
  }

  const factory = {
    resolveForAttachmentRecord: jest.fn(async () => driver),
    resolveForPartition: jest.fn(async () => driver),
  } as unknown as StorageDriverFactory

  const resolveAccessContext = options.withoutAccessContext
    ? null
    : jest.fn(() => createAttachmentAccessContext(container))

  const service = new DefaultAttachmentService(
    em as unknown as EntityManager,
    factory,
    null,
    resolveAccessContext,
  )

  return { service, em, rbacService, driver, factory, resolveAccessContext }
}

afterEach(() => {
  registerAttachmentAccessResolvers([])
  delete process.env.OM_ATTACHMENT_STORAGE_POLICY
})

describe('DefaultAttachmentService.describeManyAuthorized & readAuthorized', () => {
  it('enforces non-null scope pinning and blocks cross-tenant, cross-org, and global rows even for superadmin', async () => {
    const globalRow = makeAttachment({ id: ATT_2, tenantId: null, organizationId: null })
    const foreignRow = makeAttachment({ id: ATT_3, tenantId: OTHER_TENANT_ID, organizationId: OTHER_ORG_ID })
    const { service, em } = makeHarness({
      attachments: [makeAttachment(), globalRow, foreignRow],
      isSuperAdmin: true,
    })

    // Missing scope fails closed with 403
    await expect(
      service.describeManyAuthorized({
        attachmentIds: [ATT_1],
        auth: createAuth({ tenantId: null }),
      }),
    ).rejects.toMatchObject({ status: 403 })

    // Global (null, null) and foreign rows are invisible even to superadmin
    await expect(
      service.describeManyAuthorized({
        attachmentIds: [ATT_2],
        auth: createAuth({ isSuperAdmin: true }),
      }),
    ).rejects.toMatchObject({ status: 404 })

    await expect(
      service.readAuthorized({
        attachmentId: ATT_3,
        auth: createAuth({ isSuperAdmin: true }),
      }),
    ).rejects.toMatchObject({ status: 404 })

    // Invalid UUID fails closed with 404
    await expect(
      service.readAuthorized({
        attachmentId: 'not-a-uuid',
        auth: createAuth({ isSuperAdmin: true }),
      }),
    ).rejects.toMatchObject({ status: 404 })

    expect(em.flush).not.toHaveBeenCalled()
  })

  it('enforces partitionMatchesScope and strict storage partition existence', async () => {
    const partialNullPartition = makePartition({
      code: 'privateAttachments',
      tenantId: TENANT_ID,
      organizationId: null,
    })
    const { service } = makeHarness({ partitions: [partialNullPartition] })

    await expect(
      service.describeManyAuthorized({
        attachmentIds: [ATT_1],
        auth: createAuth(),
      }),
    ).rejects.toMatchObject({ status: 403 })

    // onDenied: 'omit' omits mismatched/partial-null partitions silently
    const omitted = await service.describeManyAuthorized({
      attachmentIds: [ATT_1],
      auth: createAuth(),
      onDenied: 'omit',
    })
    expect(omitted).toEqual([])

    // Also test readAuthorized rejects mismatched partition with 403
    const mismatchedReadHarness = makeHarness({
      partitions: [makePartition({ code: 'privateAttachments', tenantId: TENANT_ID, organizationId: OTHER_ORG_ID })],
    })
    await expect(
      mismatchedReadHarness.service.readAuthorized({
        attachmentId: ATT_1,
        auth: createAuth(),
      }),
    ).rejects.toMatchObject({ status: 403 })

    // Strict storage policy propagates AttachmentStorageConfigurationError when partition is missing
    process.env.OM_ATTACHMENT_STORAGE_POLICY = 'strict'
    const missingPartitionHarness = makeHarness({ partitions: [] })
    await expect(
      missingPartitionHarness.service.readAuthorized({
        attachmentId: ATT_1,
        auth: createAuth(),
      }),
    ).rejects.toBeInstanceOf(AttachmentStorageConfigurationError)
  })

  it('enforces attachments.view and fails closed when accessContext is unavailable', async () => {
    const noFeature = makeHarness({ userFeatures: [] })
    await expect(
      noFeature.service.describeManyAuthorized({
        attachmentIds: [ATT_1],
        auth: createAuth(),
      }),
    ).rejects.toMatchObject({ status: 403 })

    const noContext = makeHarness({ withoutAccessContext: true })
    await expect(
      noContext.service.describeManyAuthorized({
        attachmentIds: [ATT_1],
        auth: createAuth(),
      }),
    ).rejects.toMatchObject({ status: 403 })
    await expect(
      noContext.service.readAuthorized({
        attachmentId: ATT_1,
        auth: createAuth(),
      }),
    ).rejects.toMatchObject({ status: 403 })
  })

  it('enforces documents and messages BYTE_OWNER_REQUIREMENTS resolvers and supports onDenied: omit', async () => {
    const docAtt = makeAttachment({ id: ATT_1, entityId: 'documents:document', recordId: 'doc-1' })
    const msgAtt = makeAttachment({ id: ATT_2, entityId: 'messages:message', recordId: 'msg-1' })
    const resolvers: AttachmentAccessResolverEntry[] = [
      {
        id: 'documents.document-attachments',
        targetPartition: '*',
        targetEntity: 'documents:document',
        actions: ['read'],
        resolve: async ({ attachment }) =>
          attachment.recordId === 'doc-1'
            ? { ok: true }
            : { ok: false, status: 404, reason: 'not_shared' },
      },
      {
        id: 'messages.message-attachments',
        targetPartition: '*',
        targetEntity: 'messages:message',
        actions: ['read'],
        resolve: async () => ({ ok: false, status: 404, reason: 'not_participant' }),
      },
    ]
    registerAttachmentAccessResolvers([
      { moduleId: 'documents', resolvers: [resolvers[0]] },
      { moduleId: 'messages', resolvers: [resolvers[1]] },
    ])

    const { service, em } = makeHarness({ attachments: [docAtt, msgAtt] })

    await expect(
      service.describeManyAuthorized({
        attachmentIds: [ATT_1, ATT_2],
        auth: createAuth(),
      }),
    ).rejects.toMatchObject({ status: 404 })

    const omitted = await service.describeManyAuthorized({
      attachmentIds: [ATT_1, ATT_2, 'invalid-id'],
      auth: createAuth(),
      onDenied: 'omit',
    })
    expect(omitted.map((a) => a.id)).toEqual([ATT_1])
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('aborts bounded streaming immediately on stale fileSize and destroys the stream without reading full body', async () => {
    const destroySpy = jest.fn()
    let chunksSent = 0
    const oversizedStream = new Readable({
      read() {
        chunksSent += 1
        if (chunksSent <= 10) {
          this.push(Buffer.alloc(4, 0x61))
        } else {
          this.push(null)
        }
      },
    })
    const origDestroy = oversizedStream.destroy.bind(oversizedStream)
    oversizedStream.destroy = ((err?: Error) => {
      destroySpy()
      return origDestroy(err)
    }) as typeof oversizedStream.destroy

    const staleRow = makeAttachment({ fileSize: 4 }) // metadata says 4 bytes, actual stream yields 40
    const { service, driver } = makeHarness({
      attachments: [staleRow],
      driver: {
        key: 'local',
        read: jest.fn(async () => ({ buffer: Buffer.alloc(40) })),
        readStream: jest.fn(async () => oversizedStream),
      },
    })

    await expect(
      service.readAuthorized({
        attachmentId: ATT_1,
        auth: createAuth(),
        maxBytes: 6,
      }),
    ).rejects.toMatchObject({
      status: 413,
      body: expect.objectContaining({ code: 'ATTACHMENT_SIZE_LIMIT_EXCEEDED' }),
    })
    expect(destroySpy).toHaveBeenCalled()
    expect(driver.read).not.toHaveBeenCalled()
  })

  it('destroys stream immediately on AbortSignal abort during readAuthorized', async () => {
    const destroySpy = jest.fn()
    const hangingStream = new Readable({
      read() {
        // never pushes
      },
    })
    const origDestroy = hangingStream.destroy.bind(hangingStream)
    hangingStream.destroy = ((err?: Error) => {
      destroySpy()
      return origDestroy(err)
    }) as typeof hangingStream.destroy

    const { service } = makeHarness({
      driver: {
        key: 'local',
        read: jest.fn(),
        readStream: jest.fn(async () => hangingStream),
      },
    })

    const controller = new AbortController()
    const promise = service.readAuthorized({
      attachmentId: ATT_1,
      auth: createAuth(),
      maxBytes: 1024,
      signal: controller.signal,
    })
    setTimeout(() => controller.abort(), 10)
    await expect(promise).rejects.toMatchObject({ name: 'AbortError' })
    expect(destroySpy).toHaveBeenCalled()
  })

  it('refuses drivers failing supportsBoundedStreamRead with 503 ATTACHMENT_BOUNDED_READ_UNSUPPORTED without calling driver.read', async () => {
    const readSpy = jest.fn(async () => ({ buffer: Buffer.from('hello') }))
    const noStreamDriver = { key: 'legacy-custom', read: readSpy }
    expect(supportsBoundedStreamRead(noStreamDriver)).toBe(false)

    const { service } = makeHarness({ driver: noStreamDriver })
    await expect(
      service.readAuthorized({
        attachmentId: ATT_1,
        auth: createAuth(),
        maxBytes: 100,
      }),
    ).rejects.toMatchObject({
      status: 503,
      body: expect.objectContaining({ code: 'ATTACHMENT_BOUNDED_READ_UNSUPPORTED' }),
    })
    expect(readSpy).not.toHaveBeenCalled()

    const capFalseDriver = {
      key: 'custom-cap-false',
      capabilities: { streamingDownload: false },
      read: readSpy,
      readStream: jest.fn(async () => Readable.from([Buffer.from('hello')])),
    }
    expect(supportsBoundedStreamRead(capFalseDriver)).toBe(false)
    const capHarness = makeHarness({ driver: capFalseDriver })
    await expect(
      capHarness.service.readAuthorized({
        attachmentId: ATT_1,
        auth: createAuth(),
        maxBytes: 100,
      }),
    ).rejects.toMatchObject({
      status: 503,
      body: expect.objectContaining({ code: 'ATTACHMENT_BOUNDED_READ_UNSUPPORTED' }),
    })
    expect(readSpy).not.toHaveBeenCalled()
  })

  it('maps owner-policy resolver timeout to 504 CrudHttpError', async () => {
    const docAtt = makeAttachment({ id: ATT_1, entityId: 'documents:document', recordId: 'doc-slow' })
    registerAttachmentAccessResolvers([
      {
        moduleId: 'documents',
        resolvers: [
          {
            id: 'documents.document-attachments',
            targetPartition: '*',
            targetEntity: 'documents:document',
            actions: ['read'],
            timeoutMs: 15,
            resolve: async () => {
              await new Promise((resolve) => setTimeout(resolve, 100))
              return { ok: true }
            },
          },
        ],
      },
    ])
    const { service } = makeHarness({ attachments: [docAtt] })
    await expect(
      service.describeManyAuthorized({
        attachmentIds: [ATT_1],
        auth: createAuth(),
      }),
    ).rejects.toMatchObject({ status: 504 })
  })

  it('honors Phase A batched O(1) query budget and Phase B fresh per-file access context', async () => {
    const a1 = makeAttachment({ id: ATT_1 })
    const a2 = makeAttachment({ id: ATT_2 })
    const { service, em, rbacService, resolveAccessContext } = makeHarness({ attachments: [a1, a2] })

    const batch = await service.describeManyAuthorized({
      attachmentIds: [ATT_1, ATT_2],
      auth: createAuth(),
    })
    expect(batch.map((m) => m.id)).toEqual([ATT_1, ATT_2])
    // Phase A: 1 Attachment find + 1 AttachmentPartition find + 1 shared AttachmentAccessContext + 1 projectSubject
    expect(em.find).toHaveBeenCalledTimes(2)
    expect(resolveAccessContext).toHaveBeenCalledTimes(1)
    expect(rbacService.loadAcl).toHaveBeenCalledTimes(1)
    expect(rbacService.getEffectiveFeatures).toHaveBeenCalledTimes(1)

    // Phase B: fresh per-file readAuthorized calls create a fresh access context each time
    const r1 = await service.readAuthorized({ attachmentId: ATT_1, auth: createAuth(), maxBytes: 100 })
    const r2 = await service.readAuthorized({ attachmentId: ATT_2, auth: createAuth(), maxBytes: 100 })
    expect(r1.buffer.toString('utf8')).toBe('hello')
    expect(r2.buffer.toString('utf8')).toBe('hello')
    expect(resolveAccessContext).toHaveBeenCalledTimes(3)
    expect(rbacService.loadAcl).toHaveBeenCalledTimes(3)
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('supports LegacyPublicStorageDriver.readStream for bounded reads and rejects traversal and symlinks', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'om-legacy-public-'))
    const outsideDir = mkdtempSync(join(tmpdir(), 'om-legacy-outside-'))
    const origCwd = process.cwd()
    try {
      mkdirSync(join(tempDir, 'public', 'uploads'), { recursive: true })
      writeFileSync(join(tempDir, 'public', 'uploads', 'hello.txt'), 'legacy-bytes')
      writeFileSync(join(outsideDir, 'secret.txt'), 'outside-secret')
      symlinkSync(join(outsideDir, 'secret.txt'), join(tempDir, 'public', 'uploads', 'escape-link.txt'))
      process.chdir(tempDir)
      const driver = new LegacyPublicStorageDriver()
      expect(supportsBoundedStreamRead(driver)).toBe(true)
      const stream = await driver.readStream('public', 'public/uploads/hello.txt')
      const chunks: Buffer[] = []
      for await (const chunk of stream) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
      }
      expect(Buffer.concat(chunks).toString('utf8')).toBe('legacy-bytes')

      await expect(driver.readStream('public', '../../etc/passwd')).rejects.toThrow(/escapes its containment root/i)
      await expect(driver.readStream('public', '.env')).rejects.toThrow(/escapes its containment root/i)
      await expect(driver.readStream('public', 'public/uploads/escape-link.txt')).rejects.toThrow(
        /escapes root via symlink/i,
      )
    } finally {
      process.chdir(origCwd)
      rmSync(tempDir, { recursive: true, force: true })
      rmSync(outsideDir, { recursive: true, force: true })
    }
  })

  it('swallows async teardown errors emitted after stream.destroy() on overflow and abort paths', async () => {
    const makeTeardownErrorStream = (emitChunkImmediately: boolean) => {
      let pushed = false
      return new Readable({
        read() {
          if (emitChunkImmediately && !pushed) {
            pushed = true
            this.push(Buffer.alloc(32, 0x41))
          }
        },
        destroy(_err, cb) {
          process.nextTick(() => cb(new Error('async teardown transport reset')))
        },
      })
    }

    // 1) Size-limit overflow teardown
    const { service: overflowService } = makeHarness({
      attachments: [makeAttachment({ fileSize: 4 })],
      driver: {
        readStream: jest.fn(async () => makeTeardownErrorStream(true)),
      },
    })
    await expect(
      overflowService.readAuthorized({ attachmentId: ATT_1, auth: createAuth(), maxBytes: 8 }),
    ).rejects.toMatchObject({ status: 413 })

    // 2) Mid-stream AbortSignal teardown
    const midAbortController = new AbortController()
    const { service: abortService } = makeHarness({
      driver: {
        readStream: jest.fn(async () => {
          const stream = makeTeardownErrorStream(false)
          setTimeout(() => midAbortController.abort(), 5)
          return stream
        }),
      },
    })
    await expect(
      abortService.readAuthorized({
        attachmentId: ATT_1,
        auth: createAuth(),
        maxBytes: 100,
        signal: midAbortController.signal,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' })

    // 3) Pre-aborted AbortSignal teardown
    const preAbortController = new AbortController()
    preAbortController.abort()
    const { service: preAbortService } = makeHarness({
      driver: {
        readStream: jest.fn(async () => makeTeardownErrorStream(false)),
      },
    })
    await expect(
      preAbortService.readAuthorized({
        attachmentId: ATT_1,
        auth: createAuth(),
        maxBytes: 100,
        signal: preAbortController.signal,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' })

    // Allow nextTick teardown error callbacks to flush without crashing the process
    await new Promise((resolve) => setTimeout(resolve, 20))
  })
})
