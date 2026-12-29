/** @jest-environment node */

import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import {
  BOOTSTRAP_REGISTRATIONS_FAILED_KEY,
  markBootstrapRegistrationsFailed,
} from '@open-mercato/shared/lib/bootstrap/bootstrapRegistrations'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type { Attachment, AttachmentPartition } from '../../data/entities'
import { registerAttachmentAccessResolvers } from '../access-registry'
import { createAttachmentAccessContext } from '../access-runner'
import { scanAuthorizedAttachments } from '../access-query'
import {
  isLibraryFastPathSupported,
  listAuthorizedLibraryAttachments,
  resolveLibraryProtectionPlan,
} from '../library-query'

jest.mock('../../data/entities', () => ({
  Attachment: class Attachment {},
  AttachmentPartition: class AttachmentPartition {},
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ t: (key: string) => key }),
}))
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: jest.fn(),
}))

const scope = { tenantId: 'tenant-1', organizationId: 'org-1' }
const auth = { sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' }

function makePartition(overrides: Partial<AttachmentPartition> = {}): AttachmentPartition {
  return {
    id: 'part-1',
    code: 'privateAttachments',
    title: 'Private',
    isPublic: false,
    tenantId: null,
    organizationId: null,
    accessResolverRequirements: null,
    libraryExcludedEntities: null,
    ...overrides,
  } as AttachmentPartition
}

beforeEach(() => {
  jest.clearAllMocks()
  registerAttachmentAccessResolvers([])
})

afterEach(() => {
  registerAttachmentAccessResolvers([])
  delete (globalThis as Record<string, unknown>)[BOOTSTRAP_REGISTRATIONS_FAILED_KEY]
  jest.useRealTimers()
})

describe('resolveLibraryProtectionPlan', () => {
  it('returns unprotected when registry is valid and no declarations or durable requirements match candidate partitions', () => {
    const partitions = [
      makePartition({ code: 'privateAttachments' }),
      makePartition({ code: 'productsMedia', isPublic: true }),
    ]
    expect(resolveLibraryProtectionPlan({ partitions, scope })).toEqual({
      mode: 'unprotected',
      visiblePartitionCodes: ['privateAttachments', 'productsMedia'],
    })
  })

  it('fails closed to scan when bootstrap registrations failed or registry is invalid', () => {
    markBootstrapRegistrationsFailed()
    expect(resolveLibraryProtectionPlan({ partitions: [makePartition()], scope })).toEqual({
      mode: 'scan',
      reason: 'invalid_registry',
    })
  })

  it('fails closed to scan when concrete tenant or organization scope is missing', () => {
    expect(resolveLibraryProtectionPlan({
      partitions: [makePartition()],
      scope: { tenantId: 'tenant-1', organizationId: null },
    })).toEqual({
      mode: 'scan',
      reason: 'missing_scope',
    })
    expect(resolveLibraryProtectionPlan({
      partitions: [makePartition()],
      scope: { tenantId: null, organizationId: 'org-1' },
    })).toEqual({
      mode: 'scan',
      reason: 'missing_scope',
    })
  })

  it('fails closed to scan when durable partition requirements are malformed', () => {
    const malformed = makePartition({ accessResolverRequirements: { broken: true } as unknown as null })
    expect(resolveLibraryProtectionPlan({ partitions: [malformed], scope })).toEqual({
      mode: 'scan',
      reason: 'invalid_requirements',
    })
  })

  it('fails closed to scan on whole-partition wildcard selectors from durable requirements, protectedTargets, or active resolvers', () => {
    const wildcardDurable = makePartition({
      accessResolverRequirements: [{ resolverId: 'docs.all', targetEntity: '*' }],
    })
    expect(resolveLibraryProtectionPlan({ partitions: [wildcardDurable], scope })).toEqual({
      mode: 'scan',
      reason: 'wildcard_owner',
    })

    registerAttachmentAccessResolvers([{
      moduleId: 'docs',
      resolvers: [{ id: 'docs.any', targetPartition: 'privateAttachments', resolve: async () => ({ ok: true }) }],
    }])
    expect(resolveLibraryProtectionPlan({ partitions: [makePartition()], scope })).toEqual({
      mode: 'scan',
      reason: 'wildcard_owner',
    })
  })

  it('keeps disabled required providers protected via durable partition requirements', () => {
    registerAttachmentAccessResolvers([])
    const partition = makePartition({
      accessResolverRequirements: [{ resolverId: 'documents.document-attachments', targetEntity: 'documents:document' }],
    })
    expect(resolveLibraryProtectionPlan({ partitions: [partition], scope })).toEqual({
      mode: 'conditional',
      visiblePartitionCodes: ['privateAttachments'],
      rules: [{
        partitionCode: 'privateAttachments',
        exactEntities: ['documents:document'],
        prefixSelectors: [],
      }],
    })
  })

  it('splits exact and terminal-prefix selectors and isolates partition-filtered queries', () => {
    registerAttachmentAccessResolvers([{
      moduleId: 'clinical',
      resolvers: [
        {
          id: 'clinical.records',
          targetPartition: 'privateAttachments',
          targetEntity: 'clinical.*',
          resolve: async () => ({ ok: true }),
        },
        {
          id: 'clinical.read-only',
          targetPartition: 'productsMedia',
          targetEntity: 'clinical:chart',
          actions: ['read'],
          resolve: async () => ({ ok: true }),
        },
      ],
      protectedTargets: [
        { resolverId: 'clinical.records', targetPartition: 'privateAttachments', targetEntity: 'clinical:exact' },
      ],
    }])
    const partitions = [
      makePartition({ code: 'privateAttachments' }),
      makePartition({ code: 'productsMedia', isPublic: true }),
    ]

    expect(resolveLibraryProtectionPlan({ partitions, scope, partitionFilter: 'productsMedia' })).toEqual({
      mode: 'unprotected',
      visiblePartitionCodes: ['productsMedia'],
    })

    expect(resolveLibraryProtectionPlan({ partitions, scope, partitionFilter: 'unknownPartition' })).toEqual({
      mode: 'empty',
    })

    expect(resolveLibraryProtectionPlan({ partitions, scope })).toEqual({
      mode: 'conditional',
      visiblePartitionCodes: ['privateAttachments', 'productsMedia'],
      rules: [{
        partitionCode: 'privateAttachments',
        exactEntities: ['clinical:exact'],
        prefixSelectors: ['clinical.'],
      }],
    })
  })

  it('uses the most specific visible partition when an organization partition overrides a global partition code', () => {
    const partitions = [
      makePartition({ code: 'shared', tenantId: null, organizationId: null, accessResolverRequirements: [] }),
      makePartition({
        id: 'part-org',
        code: 'shared',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        accessResolverRequirements: [{ resolverId: 'documents.document-attachments', targetEntity: 'documents:document' }],
      }),
    ]
    expect(resolveLibraryProtectionPlan({ partitions, scope })).toEqual({
      mode: 'conditional',
      visiblePartitionCodes: ['shared'],
      rules: [{
        partitionCode: 'shared',
        exactEntities: ['documents:document'],
        prefixSelectors: [],
      }],
    })
  })
})

describe('late policy completion and 504 budget enforcement', () => {
  it('ignores late resolver completion after whole-pass scan timeout without unhandled rejections or extra batches', async () => {
    jest.useFakeTimers()
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => { unhandled.push(reason) }
    process.on('unhandledRejection', onUnhandled)

    let releaseLateAllow: ((value: { ok: true }) => void) | undefined
    const resolve = jest.fn(
      () => new Promise<{ ok: true }>((resolveDecision) => { releaseLateAllow = resolveDecision }),
    )
    registerAttachmentAccessResolvers([{
      moduleId: 'documents',
      resolvers: [{
        id: 'documents.files',
        targetPartition: '*',
        targetEntity: 'documents:document',
        timeoutMs: 10_000,
        resolve,
      }],
    }])
    const container = {
      resolve: () => ({
        loadAcl: async () => ({ isSuperAdmin: false, organizations: ['org-1'] }),
        getEffectiveFeatures: async () => ['documents.view'],
      }),
    } as unknown as AwilixContainer
    const partition = makePartition()
    const batch = Array.from({ length: 100 }, (_, index) => ({
      id: `att-${index}`,
      entityId: 'documents:document',
      recordId: `doc-${index}`,
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      partitionCode: 'privateAttachments',
      fileName: `doc-${index}.pdf`,
      mimeType: 'application/pdf',
      storageMetadata: { tags: ['late-tag'] },
    })) as Attachment[]
    const loadBatch = jest.fn(async (offset: number) => (offset === 0 ? batch : []))

    try {
      const pending = scanAuthorizedAttachments({
        auth,
        context: createAttachmentAccessContext(container),
        partitions: [partition],
        loadBatch,
        offset: 0,
        limit: 25,
        collectTags: true,
        deadline: Date.now() + 25,
      })
      const assertion = expect(pending).rejects.toMatchObject({ status: 504 })
      await jest.advanceTimersByTimeAsync(30)
      await assertion

      // Complete the resolver AFTER the 504 already settled.
      releaseLateAllow?.({ ok: true })
      await Promise.resolve()
      await Promise.resolve()
      await jest.advanceTimersByTimeAsync(10)

      expect(loadBatch).toHaveBeenCalledTimes(1)
      expect(resolve).toHaveBeenCalledTimes(1)
      expect(unhandled).toEqual([])
      expect(jest.getTimerCount()).toBe(0)
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it('rejects immediately with 504 when the deadline has already expired before loading any batch', async () => {
    const loadBatch = jest.fn(async () => [])
    const container = { resolve: jest.fn() } as unknown as AwilixContainer
    await expect(scanAuthorizedAttachments({
      auth,
      context: createAttachmentAccessContext(container),
      partitions: [makePartition()],
      loadBatch,
      deadline: Date.now() - 1,
    })).rejects.toMatchObject({ status: 504 })
    expect(loadBatch).not.toHaveBeenCalled()
  })

  it('aborts a stalled fast-path snapshot transaction at the deadline with REQUIRES_NEW isolation and maps PG 57014 cancellations to 504', async () => {
    jest.useFakeTimers()
    const reportError = jest.fn()
    jest.mocked(getTelemetryRuntime).mockReturnValue({ reportError } as never)

    let capturedOptions: { signal?: AbortSignal; propagation?: unknown; isolationLevel?: unknown; readOnly?: boolean } | undefined
    let rejectLateTx: ((error: unknown) => void) | undefined
    const forkedEm = {
      transactional: jest.fn((_work: unknown, options?: typeof capturedOptions) => {
        capturedOptions = options
        return new Promise((_resolve, reject) => { rejectLateTx = reject })
      }),
    }
    const fork = jest.fn(() => forkedEm)
    const stalledEm = {
      fork,
      transactional: jest.fn(),
      createQueryBuilder: jest.fn(),
      getKysely: jest.fn(),
      getConnection: () => ({ execute: jest.fn() }),
    } as unknown as EntityManager
    expect(isLibraryFastPathSupported(stalledEm)).toBe(true)

    const container = { resolve: jest.fn() } as unknown as AwilixContainer
    const pending = listAuthorizedLibraryAttachments({
      em: stalledEm,
      container,
      auth,
      scope,
      partitions: [makePartition()],
      excludedEntityIds: [],
      filters: { tags: ['  ', ''] },
      pagination: { offset: 0, limit: 25 },
      sort: { column: 'a.created_at', dir: 'desc' },
      context: createAttachmentAccessContext(container),
      deadline: Date.now() + 30,
    })
    const assertion = expect(pending).rejects.toMatchObject({ status: 504 })
    await jest.advanceTimersByTimeAsync(35)
    await assertion
    expect(fork).toHaveBeenCalledWith({ clear: true, useContext: false, disableContextResolution: true })
    expect(fork).toHaveBeenCalledWith({
      clear: true,
      useContext: false,
      disableContextResolution: true,
      signal: capturedOptions?.signal,
    })
    expect(capturedOptions?.signal?.aborted).toBe(true)
    expect(capturedOptions?.propagation).toBe('requires_new')
    expect(capturedOptions?.isolationLevel).toBe('repeatable read')
    expect(capturedOptions?.readOnly).toBe(true)
    expect(reportError).toHaveBeenCalledTimes(1)
    expect(reportError).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ module: 'attachments', code: 'attachments.library_query_timeout' }),
    )

    // Normal AbortError arriving after timeout must NOT fire a spurious late_error.
    rejectLateTx?.(capturedOptions?.signal?.reason)
    await Promise.resolve()
    await Promise.resolve()
    expect(reportError).toHaveBeenCalledTimes(1)
    expect(jest.getTimerCount()).toBe(0)

    // Unexpected post-timeout DB rejection MUST report attachments.library_query_late_error without unhandledRejection.
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => { unhandled.push(reason) }
    process.on('unhandledRejection', onUnhandled)
    try {
      reportError.mockClear()
      let rejectUnexpectedLate: ((error: unknown) => void) | undefined
      const unexpectedStalledEm = {
        fork: jest.fn(() => ({
          transactional: jest.fn(() => new Promise((_resolve, reject) => { rejectUnexpectedLate = reject })),
        })),
        transactional: jest.fn(),
        createQueryBuilder: jest.fn(),
        getKysely: jest.fn(),
        getConnection: () => ({ execute: jest.fn() }),
      } as unknown as EntityManager
      const latePending = listAuthorizedLibraryAttachments({
        em: unexpectedStalledEm,
        container,
        auth,
        scope,
        partitions: [makePartition()],
        excludedEntityIds: [],
        filters: { tags: [] },
        pagination: { offset: 0, limit: 25 },
        sort: { column: 'a.created_at', dir: 'desc' },
        context: createAttachmentAccessContext(container),
        deadline: Date.now() + 20,
      })
      const lateAssertion = expect(latePending).rejects.toMatchObject({ status: 504 })
      await jest.advanceTimersByTimeAsync(25)
      await lateAssertion

      rejectUnexpectedLate?.(new Error('connection reset by peer'))
      await Promise.resolve()
      await Promise.resolve()
      expect(unhandled).toEqual([])
      expect(reportError).toHaveBeenCalledWith(
        expect.any(Error),
        expect.objectContaining({ module: 'attachments', code: 'attachments.library_query_late_error' }),
      )
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }

    jest.useRealTimers()
    reportError.mockClear()
    const pgCanceledEm = {
      transactional: jest.fn(async () => {
        throw Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' })
      }),
      createQueryBuilder: jest.fn(),
      getKysely: jest.fn(),
      getConnection: () => ({ execute: jest.fn() }),
    } as unknown as EntityManager

    await expect(listAuthorizedLibraryAttachments({
      em: pgCanceledEm,
      container,
      auth,
      scope,
      partitions: [makePartition()],
      excludedEntityIds: [],
      filters: { tags: [] },
      pagination: { offset: 0, limit: 25 },
      sort: { column: 'a.created_at', dir: 'desc' },
      context: createAttachmentAccessContext(container),
      deadline: Date.now() + 5_000,
    })).rejects.toMatchObject({ status: 504 })
    expect(reportError).toHaveBeenCalledTimes(1)
    expect(reportError).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ module: 'attachments', code: 'attachments.library_query_timeout' }),
    )
  })
})
