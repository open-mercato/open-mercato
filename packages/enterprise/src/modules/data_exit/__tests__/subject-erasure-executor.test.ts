import type { EntityManager } from '@mikro-orm/postgresql'
import type { PrivacyEraseOptions, PrivacyRequest } from '@open-mercato/shared/modules/privacy'
import { previewSubjectErasure } from '../lib/subjectErasurePlanner'
import type { DataExitRun } from '../data/entities'
import { beginErasureEffects, erasureOwnerReceiptTransaction, isLeaseLost } from '../lib/runStore'
import { processDataExitRun, type RunWorkerPorts } from '../lib/runWorker'
import {
  computeCertificateSha256,
  executeSubjectErasure,
} from '../lib/subjectErasureExecutor'
import { buildSubjectPrivacyRegistry, type PrivacyOperationHandler } from '../lib/subjectRegistry'

describe('subjectErasureExecutor and worker dispatch', () => {
  const tenantId = '00000000-0000-4000-8000-000000000001'
  const orgId = '00000000-0000-4000-8000-000000000010'
  const actorUserId = '00000000-0000-4000-8000-000000000099'
  const personA = { kind: 'customers:person', id: '00000000-0000-4000-8000-000000000101', maskedLabel: 'J*** D**' }
  const personB = { kind: 'customers:person', id: '00000000-0000-4000-8000-000000000102', maskedLabel: 'A*** S***' }

  const modules = [
    {
      id: 'sales',
      privacy: {
        dataClasses: [
          {
            id: 'sales.orders',
            subjectKinds: ['customers:person'],
            tables: ['sales_orders'],
            handler: 'salesPrivacyHandler',
            eraseMode: 'anonymize' as const,
            erasePhase: 'dependant' as const,
            eraseOrder: 50,
            supportedEraseModes: ['anonymize', 'hard_delete'] as ('anonymize' | 'hard_delete')[],
            capabilities: ['export', 'erase'] as ('export' | 'erase')[],
          },
        ],
      },
    },
    {
      id: 'customers',
      privacy: {
        dataClasses: [
          {
            id: 'customers.people',
            subjectKinds: ['customers:person'],
            tables: ['customer_entities', 'customer_people'],
            handler: 'customersPrivacyHandler',
            eraseMode: 'delete' as const,
            erasePhase: 'root' as const,
            eraseOrder: 100,
            supportedEraseModes: ['anonymize', 'hard_delete'] as ('anonymize' | 'hard_delete')[],
            capabilities: ['export', 'erase'] as ('export' | 'erase')[],
            identifierKinds: ['email'],
          },
        ],
      },
    },
    {
      id: 'search',
      privacy: {
        dataClasses: [
          {
            id: 'search.indexes',
            subjectKinds: [],
            tables: [],
            derivedStores: ['search_tokens'],
            handler: 'searchPrivacyHandler',
            eraseMode: 'delete' as const,
            erasePhase: 'post_erase' as const,
            eraseOrder: 50,
            capabilities: ['post_erase'] as ['post_erase'],
          },
        ],
      },
    },
  ]

  function makeRun(overrides: Partial<DataExitRun> = {}): DataExitRun {
    return {
      id: 'run-erasure-1',
      tenantId,
      organizationId: orgId,
      kind: 'subject_delete',
      erasurePolicy: 'fallback_anonymize',
      reasonCode: 'dsr_art17_request',
      ticketRef: 'GDPR-42',
      mode: 'plain',
      includeFiles: false,
      archiveEncrypted: false,
      partSizeBytes: '0',
      status: 'running',
      requestedByUserId: actorUserId,
      approvedByUserId: null,
      createdAt: new Date('2026-12-11T10:00:00.000Z'),
      startedAt: new Date('2026-12-11T10:00:01.000Z'),
      updatedAt: new Date('2026-12-11T10:00:01.000Z'),
      attempt: 1,
      cancelRequested: false,
      resumable: false,
      totals: { records: 0, files: 0, bytes: 0, parts: 0 },
      ...overrides,
    } as DataExitRun
  }

  async function confirmedRun(
    run: DataExitRun,
    registry: ReturnType<typeof buildSubjectPrivacyRegistry>,
    handlers: Record<string, PrivacyOperationHandler>,
    subjects: (typeof personA)[],
    identifiers: { kind: string; value: string }[] = [],
  ) {
    const preview = await previewSubjectErasure({
      registry,
      container: {} as any,
      resolveHandler: (dataClass) => handlers[dataClass.handler] ?? null,
    }, {
      scope: { tenantId, organizationId: orgId },
      actorUserId,
      mode: 'hard_delete',
      hardDeletePolicy: run.erasurePolicy ?? 'strict',
      target: { subjects, verifiedIdentifiers: identifiers },
    })
    return makeRun({ ...run, planHash: preview.planDigest })
  }

  it.each(['records', 'coverage'])('rejects confirmed impact drift in %s before starting effects', async (drift) => {
    const registry = buildSubjectPrivacyRegistry(modules)
    let matchingRecords = 1
    const erase = jest.fn(async (_request: PrivacyRequest, options: PrivacyEraseOptions) => {
      expect(options.dryRun).toBe(true)
      return { deleted: matchingRecords, anonymized: 0, retained: [], touched: [], filesToDelete: [] }
    })
    const lockSubject = jest.fn()
    const handlers = {
      salesPrivacyHandler: { eraseSubject: erase },
      customersPrivacyHandler: { eraseSubject: erase, lockSubject },
    }
    const run = await confirmedRun(makeRun(), registry, handlers, [personA])
    if (drift === 'records') matchingRecords += 1
    const beginEffects = jest.fn()
    const result = await executeSubjectErasure({
      run,
      registry: drift === 'coverage' ? buildSubjectPrivacyRegistry(modules.slice(1)) : registry,
      subjectRequest: { subjects: [personA], identifiers: [] },
    }, {
      container: {} as any,
      resolveHandler: (dataClass) => handlers[dataClass.handler as keyof typeof handlers] ?? null,
      beginEffects,
    })

    expect(result).toMatchObject({ status: 'refused', errorCode: 'plan_stale', report: null })
    expect(beginEffects).not.toHaveBeenCalled()
    expect(lockSubject).not.toHaveBeenCalled()
  })

  it('honors cancellation accepted during preflight before any owner mutation', async () => {
    const registry = buildSubjectPrivacyRegistry(modules)
    const lockSubject = jest.fn()
    const erase = jest.fn(async (_request: PrivacyRequest, options: PrivacyEraseOptions) => {
      expect(options.dryRun).toBe(true)
      return { deleted: 1, anonymized: 0, retained: [], touched: [], filesToDelete: [] }
    })
    const handlers: Record<string, PrivacyOperationHandler> = {
      salesPrivacyHandler: { eraseSubject: erase },
      customersPrivacyHandler: { eraseSubject: erase, lockSubject },
    }
    const run = await confirmedRun(makeRun(), registry, handlers, [personA])
    const result = await executeSubjectErasure({
      run, registry, subjectRequest: { subjects: [personA], identifiers: [] },
    }, {
      container: {} as any,
      resolveHandler: (dataClass) => handlers[dataClass.handler] ?? null,
      beginEffects: async () => {
        expect(erase).toHaveBeenCalledTimes(4)
        return false
      },
    })

    expect(result).toMatchObject({ status: 'cancelled', report: null })
    expect(lockSubject).not.toHaveBeenCalled()
  })

  it.each([false, true])('stops downstream work after a live blocker (committed effects: %s)', async (applied) => {
    const registry = buildSubjectPrivacyRegistry(modules)
    const roots = jest.fn(async () => ({ deleted: 1, anonymized: 0, retained: [], touched: [], filesToDelete: [] }))
    const handlers: Record<string, PrivacyOperationHandler> = {
      salesPrivacyHandler: {
        eraseSubject: async (_request, options) => ({
          deleted: options.dryRun || applied ? 1 : 0,
          anonymized: 0,
          retained: [],
          touched: [],
          filesToDelete: [],
          blockers: options.dryRun ? [] : [{
            table: 'sales_orders', count: 1, reason: 'open_case', canFallbackAnonymize: false,
          }],
        }),
      },
      customersPrivacyHandler: { eraseSubject: roots },
    }
    const run = await confirmedRun(makeRun(), registry, handlers, [personA])
    const result = await executeSubjectErasure({
      run, registry, subjectRequest: { subjects: [personA], identifiers: [] },
    }, {
      container: {} as any,
      resolveHandler: (dataClass) => handlers[dataClass.handler] ?? null,
    })

    expect(result).toMatchObject({
      status: applied ? 'incomplete' : 'refused',
      report: null,
      blockers: [{ classId: 'sales.orders', reason: 'open_case' }],
    })
    expect(roots).toHaveBeenCalledTimes(2)
    expect(result.items.find((item) => item.classId === 'sales.orders')?.erasureCheckpoint.completedSubjects).toEqual([])
  })

  it('refuses cleanly on pre-flight TOCTOU drift without calling lockSubject or domain writes', async () => {
    const registry = buildSubjectPrivacyRegistry(modules)
    const lockMock = jest.fn()
    const applyMock = jest.fn()

    const handlers: Record<string, PrivacyOperationHandler> = {
      salesPrivacyHandler: {
        exportSubject: async () => ({ sections: [] }),
        eraseSubject: async (_req, opts) => {
          if (!opts.dryRun) applyMock()
          return {
            deleted: 0,
            anonymized: 0,
            retained: [],
            touched: [],
            filesToDelete: [],
            blockers: [
              {
                table: 'sales_orders',
                reason: 'open_case',
                count: 1,
                canFallbackAnonymize: false,
              },
            ],
          }
        },
      },
      customersPrivacyHandler: {
        exportSubject: async () => ({ sections: [] }),
        lockSubject: lockMock,
        eraseSubject: async (_req, opts) => {
          if (!opts.dryRun) applyMock()
          return { deleted: 1, anonymized: 0, retained: [], touched: [], filesToDelete: [], blockers: [] }
        },
      },
      searchPrivacyHandler: {
        exportSubject: async () => ({ sections: [] }),
        postErase: async () => ({ deleted: 0, anonymized: 0, retained: [], touched: [], filesToDelete: [], blockers: [] }),
      },
    }

    const result = await executeSubjectErasure(
      {
        run: makeRun({ erasurePolicy: 'strict' }),
        subjectRequest: {
          subjects: [personA],
          identifiers: [{ kind: 'email', value: 'jane@example.com' }],
        },
        registry,
      },
      {
        container: {} as any,
        resolveHandler: (dc) => handlers[dc.handler] ?? null,
      },
    )

    expect(result.status).toBe('refused')
    expect(lockMock).not.toHaveBeenCalled()
    expect(applyMock).not.toHaveBeenCalled()
    expect(result.report).toBeNull()
    expect(result.scrubbedSubjectRequest?.identifiers).toEqual([])
    expect(result.scrubbedSubjectRequest?.subjects[0].maskedLabel).toBe('')
  })

  it('executes lock -> dependant -> root (selective escalation) -> post_erase and seals minimized certificate', async () => {
    const registry = buildSubjectPrivacyRegistry(modules)
    const callLog: string[] = []

    const handlers: Record<string, PrivacyOperationHandler> = {
      salesPrivacyHandler: {
        exportSubject: async () => ({ sections: [] }),
        eraseSubject: async (req, opts) => {
          if (!opts.dryRun) callLog.push(`dep:${req.subject?.id}`)
          if (req.subject?.id === personA.id) {
            return {
              deleted: 0,
              anonymized: 1,
              retained: [
                {
                  table: 'sales_orders',
                  reason: 'legal_retention',
                  count: 1,
                  retainedUntil: null,
                  requiresRootRef: personA,
                  subject: personA,
                },
              ],
              blockers: [],
              touched: [{ entityType: 'sales:sales_order', recordId: 'ord-1', organizationId: orgId }],
              anonymizedRefs: [{ entityType: 'sales:sales_order', recordId: 'ord-1', organizationId: orgId }],
              filesToDelete: [],
            }
          }
          return { deleted: 0, anonymized: 0, retained: [], touched: [], filesToDelete: [], blockers: [] }
        },
      },
      customersPrivacyHandler: {
        exportSubject: async () => ({ sections: [] }),
        lockSubject: async (req) => {
          callLog.push(`lock:${req.subject?.id}`)
          return { locked: true }
        },
        eraseSubject: async (req, opts) => {
          if (!opts.dryRun) callLog.push(`root:${req.subject?.id}:${opts.mode}`)
          const isAnon = opts.mode === 'anonymize'
          const ref = { entityType: 'customers:customer_entity', recordId: req.subject!.id, organizationId: orgId }
          return {
            deleted: isAnon ? 0 : 1,
            anonymized: isAnon ? 1 : 0,
            retained: [],
            blockers: [],
            touched: [ref],
            deletedRefs: isAnon ? [] : [ref],
            anonymizedRefs: isAnon ? [ref] : [],
            filesToDelete: [],
          }
        },
      },
      searchPrivacyHandler: {
        exportSubject: async () => ({ sections: [] }),
        postErase: async (ctx, opts) => {
          if (!opts.dryRun) callLog.push(`post:search:${ctx.deletedRefs.length}:${ctx.anonymizedRefs.length}`)
          return {
            deleted: ctx.deletedRefs.length,
            anonymized: ctx.anonymizedRefs.length,
            retained: [],
            touched: [],
            filesToDelete: [],
            blockers: [],
          }
        },
      },
    }

    const result = await executeSubjectErasure(
      {
        run: await confirmedRun(makeRun(), registry, handlers, [personA, personB], [{ kind: 'email', value: 'jane@example.com' }]),
        subjectRequest: {
          subjects: [personA, personB],
          identifiers: [{ kind: 'email', value: 'jane@example.com' }],
        },
        registry,
        via: 'ui',
      },
      {
        container: {} as any,
        resolveHandler: (dc) => handlers[dc.handler] ?? null,
        now: () => new Date('2026-12-11T10:05:00.000Z'),
      },
    )

    expect(result.status).toBe('completed')
    expect(callLog).toEqual([
      `lock:${personA.id}`,
      `lock:${personB.id}`,
      `dep:${personA.id}`,
      `dep:${personB.id}`,
      `root:${personA.id}:anonymize`,
      `root:${personB.id}:hard_delete`,
      'post:search:1:2',
    ])
    expect(result.report).not.toBeNull()
    const { certificateSha256, ...rest } = result.report!
    expect(certificateSha256).toBe(computeCertificateSha256(rest))
    const serializedReport = JSON.stringify(result.report)
    expect(serializedReport).not.toContain('jane@example.com')
    expect(serializedReport).not.toContain('J*** D**')
    expect(result.scrubbedSubjectRequest?.identifiers).toEqual([])
  })

  it('keeps roots intact when a dependant throws, runs post_erase, and converges on retry', async () => {
    const registry = buildSubjectPrivacyRegistry(modules)
    let failSearchOnce = true
    const searchPendingSeen: unknown[] = []

    const handlers: Record<string, PrivacyOperationHandler> = {
      salesPrivacyHandler: {
        exportSubject: async () => ({ sections: [] }),
        eraseSubject: async () => ({ deleted: 0, anonymized: 0, retained: [], touched: [], filesToDelete: [], blockers: [] }),
      },
      customersPrivacyHandler: {
        exportSubject: async () => ({ sections: [] }),
        eraseSubject: async (req) => {
          const ref = { entityType: 'customers:customer_entity', recordId: req.subject!.id, organizationId: orgId }
          return {
            deleted: 1,
            anonymized: 0,
            retained: [],
            blockers: [],
            touched: [ref],
            deletedRefs: [ref],
            filesToDelete: [],
          }
        },
      },
      searchPrivacyHandler: {
        exportSubject: async () => ({ sections: [] }),
        postErase: async (ctx, opts) => {
          if (opts.dryRun) {
            return { deleted: ctx.deletedRefs.length, anonymized: 0, retained: [], touched: [], filesToDelete: [], blockers: [] }
          }
          searchPendingSeen.push(opts.previousPending ?? null)
          if (failSearchOnce) {
            failSearchOnce = false
            return {
              deleted: 0,
              anonymized: 0,
              retained: [],
              touched: [],
              filesToDelete: [],
              blockers: [],
              pending: { refs: ctx.touchedRefs, cursor: 'meilisearch_unreachable' },
            }
          }
          return {
            deleted: ctx.deletedRefs.length,
            anonymized: 0,
            retained: [],
            touched: [],
            filesToDelete: [],
            blockers: [],
            pending: null,
          }
        },
      },
    }

    const first = await executeSubjectErasure(
      {
        run: await confirmedRun(makeRun({ erasurePolicy: 'strict' }), registry, handlers, [personB]),
        subjectRequest: { subjects: [personB], identifiers: [] },
        registry,
      },
      {
        container: {} as any,
        resolveHandler: (dc) => handlers[dc.handler] ?? null,
      },
    )
    expect(first.status).toBe('incomplete')
    expect(first.report).toBeNull()
    expect(first.items.find((i) => i.classId === 'search.indexes')?.status).toBe('incomplete')

    const existingItems = first.items.map((item, idx) => ({
      id: `item-${idx}`,
      runId: 'run-erasure-1',
      moduleId: item.moduleId,
      strategyId: item.strategyId,
      format: item.format,
      position: idx,
      status: item.status,
      recordsDone: String(item.recordsDone),
      filesDone: item.filesDone,
      bytesDone: '0',
      restarted: false,
      errorCode: item.errorCode,
      erasureCheckpoint: item.erasureCheckpoint,
    })) as any[]

    const retry = await executeSubjectErasure(
      {
        run: makeRun({ erasurePolicy: 'strict' }),
        subjectRequest: { subjects: [personB], identifiers: [] },
        registry,
        existingItems,
        existingCheckpoint: first.checkpoint,
      },
      {
        container: {} as any,
        resolveHandler: (dc) => handlers[dc.handler] ?? null,
      },
    )
    expect(retry.status).toBe('completed')
    expect(retry.report).not.toBeNull()
    expect(searchPendingSeen[0]).toBeNull()
    expect(searchPendingSeen[1]).toEqual(
      expect.objectContaining({ cursor: 'meilisearch_unreachable' }),
    )
  })

  it('replays a committed owner receipt when the worker dies before checkpointing', async () => {
    const registry = buildSubjectPrivacyRegistry(modules.slice(1))
    const rootRef = { entityType: 'customers:customer_entity', recordId: personA.id, organizationId: orgId }
    const profileRef = { entityType: 'customers:customer_person_profile', recordId: personB.id, organizationId: orgId }
    const attachmentId = '00000000-0000-4000-8000-000000000209'
    const ownerOutcome = {
      deleted: 2,
      anonymized: 0,
      retained: [],
      touched: [rootRef, profileRef],
      deletedRefs: [rootRef, profileRef],
      filesToDelete: [attachmentId],
    }
    const emptyResult = { deleted: 0, anonymized: 0, retained: [], touched: [], filesToDelete: [] }
    const storedRun = makeRun({ leaseId: 'original-lease' })
    const tx = {
      findOneOrFail: jest.fn(async () => storedRun),
      flush: jest.fn(async () => undefined),
    }
    const em = {
      fork: () => ({ transactional: (work: (manager: typeof tx) => Promise<unknown>) => work(tx) }),
    } as unknown as EntityManager
    let subjectExists = true
    const mutateOwner = jest.fn(async (manager: EntityManager) => {
      expect(manager).toBe(tx)
      expect(subjectExists).toBe(true)
      subjectExists = false
      return ownerOutcome
    })
    const previewOwner = jest.fn(() => subjectExists ? ownerOutcome : emptyResult)
    const cleanup = jest.fn()
    const handlers: Record<string, PrivacyOperationHandler> = {
      customersPrivacyHandler: {
        eraseSubject: async (_request, options) => {
          if (options.dryRun) return previewOwner()
          return options.execution!.withReceipt!('erase', mutateOwner)
        },
      },
      searchPrivacyHandler: {
        postErase: async (context, options) => {
          if (!options.dryRun) cleanup(context)
          return emptyResult
        },
      },
    }
    const run = await confirmedRun(storedRun, registry, handlers, [personA])
    const input = {
      run,
      subjectRequest: { subjects: [personA], identifiers: [] },
      registry,
    }
    function dependencies(leaseId: string) {
      return {
        container: {} as Parameters<typeof executeSubjectErasure>[1]['container'],
        resolveHandler: (dataClass: { handler: string }) => handlers[dataClass.handler] ?? null,
        beginEffects: (checkpoint: Parameters<typeof beginErasureEffects>[2]) =>
          beginErasureEffects(em, run.id, checkpoint, leaseId),
        ownerReceiptTransaction: (receiptId: string) => erasureOwnerReceiptTransaction(em, run.id, leaseId, receiptId),
      }
    }

    await expect(executeSubjectErasure(input, {
      ...dependencies('original-lease'),
      onCheckpoint: async () => { throw new Error('test: checkpoint interrupted') },
    })).rejects.toThrow('checkpoint interrupted')
    expect(cleanup).not.toHaveBeenCalled()
    expect(subjectExists).toBe(false)
    const receiptId = `${run.id}:customers.people:${personA.kind}:${personA.id}`
    expect(storedRun.erasureCheckpoint?.ownerReceipts?.erase?.[receiptId]).toEqual(ownerOutcome)

    storedRun.leaseId = 'recovery-lease'
    const stale = erasureOwnerReceiptTransaction(em, run.id, 'original-lease', receiptId)
    const rejection = await stale('erase', mutateOwner).catch((error: unknown) => error)
    expect(isLeaseLost(rejection)).toBe(true)
    previewOwner.mockClear()
    const retried = await executeSubjectErasure({
      ...input,
      run: { ...run, leaseId: 'recovery-lease' },
      existingCheckpoint: storedRun.erasureCheckpoint,
    }, dependencies('recovery-lease'))

    expect(retried.status).toBe('completed')
    expect(previewOwner).not.toHaveBeenCalled()
    expect(mutateOwner).toHaveBeenCalledTimes(1)
    expect(cleanup).toHaveBeenCalledTimes(1)
    expect(cleanup).toHaveBeenCalledWith(expect.objectContaining({
      deletedRefs: [rootRef, profileRef],
      filesToDelete: [attachmentId],
    }))
    expect(retried.checkpoint.receiptWatermark).toBe(1)
    expect(retried.checkpoint.cleanupWatermark).toBe(1)
    expect(retried.report?.totals.deleted).toBe(2)
  })

  it('dispatches erasure runs in processDataExitRun before ZIP workspace setup', async () => {
    const erasureRun = makeRun()
    const freeBytes = jest.fn(async () => 0)
    const executeErasure = jest.fn(async () => ({
      status: 'completed' as const,
      finishedRun: { ...erasureRun, status: 'completed' as const },
      errorCode: null,
    }))
    const ports: RunWorkerPorts = {
      claim: async () => ({ kind: 'claimed', run: erasureRun }),
      loadRuntime: jest.fn(),
      ensureItems: jest.fn(),
      loadCheckpoint: jest.fn(),
      storeSeal: jest.fn(),
      heartbeat: jest.fn(async () => false),
      isCancelRequested: jest.fn(async () => false),
      markRetrying: jest.fn(),
      finalize: jest.fn(),
      freeBytes,
      executeErasure,
    }

    const outcome = await processDataExitRun(erasureRun.id, {
      ports,
      config: {
        workspaceDir: '/tmp/never-touched',
        maxParallelRuns: 1,
        batchDelayMs: 0,
        defaultPartSizeBytes: 1024,
        completedRetentionDays: 7,
        failedRetentionDays: 1,
        erasureReportRetentionDays: 90,
      },
    })

    expect(outcome).toEqual({ outcome: 'completed' })
    expect(executeErasure).toHaveBeenCalledTimes(1)
    expect(freeBytes).not.toHaveBeenCalled()
  })

  it('refuses at pre-flight with coverage_unknown before any lock or write when an uncovered module or table appears', async () => {
    const cleanRegistry = buildSubjectPrivacyRegistry(modules)
    const uncoveredRegistry = buildSubjectPrivacyRegistry(
      [...modules, { id: 'fixture_uncovered' }],
      undefined,
      {
        activeTables: [
          { tableName: 'sales_orders', moduleId: 'sales' },
          { tableName: 'customer_entities', moduleId: 'customers' },
          { tableName: 'customer_people', moduleId: 'customers' },
          { tableName: 'fixture_uncovered_records', moduleId: 'fixture_uncovered' },
        ],
        requireOrmMetadata: true,
      },
    )
    const lockSubject = jest.fn()
    const applyMutation = jest.fn()
    const beginEffects = jest.fn(async () => true)
    const handlers: Record<string, PrivacyOperationHandler> = {
      salesPrivacyHandler: {
        eraseSubject: async (_req, opts) => {
          if (!opts.dryRun) applyMutation('sales')
          return { deleted: 0, anonymized: 0, retained: [], touched: [], filesToDelete: [] }
        },
      },
      customersPrivacyHandler: {
        lockSubject,
        eraseSubject: async (_req, opts) => {
          if (!opts.dryRun) applyMutation('customers')
          return { deleted: 1, anonymized: 0, retained: [], touched: [], filesToDelete: [] }
        },
      },
      searchPrivacyHandler: {
        postErase: async () => ({ deleted: 0, anonymized: 0, retained: [], touched: [], filesToDelete: [] }),
      },
    }

    const queuedRun = await confirmedRun(makeRun({ erasurePolicy: 'strict' }), cleanRegistry, handlers, [personA])
    const result = await executeSubjectErasure(
      {
        run: queuedRun,
        subjectRequest: {
          subjects: [personA],
          identifiers: [{ kind: 'email', value: 'uncovered@example.com' }],
        },
        registry: uncoveredRegistry,
      },
      {
        container: {} as any,
        resolveHandler: (dc) => handlers[dc.handler] ?? null,
        beginEffects,
      },
    )

    expect(result.status).toBe('refused')
    expect(result.errorCode).toBe('coverage_unknown')
    expect(result.report).toBeNull()
    expect(result.blockers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          moduleId: 'fixture_uncovered',
          table: 'fixture_uncovered_records',
          reason: 'coverage_unknown',
          canFallbackAnonymize: false,
        }),
      ]),
    )
    expect(result.scrubbedSubjectRequest?.identifiers).toEqual([])
    expect(beginEffects).not.toHaveBeenCalled()
    expect(lockSubject).not.toHaveBeenCalled()
    expect(applyMutation).not.toHaveBeenCalled()
  })

  it('refuses a run with a missing or forged planHash before starting effects', async () => {
    const registry = buildSubjectPrivacyRegistry(modules)
    const lockSubject = jest.fn()
    const applyMutation = jest.fn()
    const beginEffects = jest.fn(async () => true)
    const handlers: Record<string, PrivacyOperationHandler> = {
      salesPrivacyHandler: {
        eraseSubject: async (_req, opts) => {
          if (!opts.dryRun) applyMutation('sales')
          return { deleted: 0, anonymized: 0, retained: [], touched: [], filesToDelete: [] }
        },
      },
      customersPrivacyHandler: {
        lockSubject,
        eraseSubject: async (_req, opts) => {
          if (!opts.dryRun) applyMutation('customers')
          return { deleted: 1, anonymized: 0, retained: [], touched: [], filesToDelete: [] }
        },
      },
      searchPrivacyHandler: {
        postErase: async () => ({ deleted: 0, anonymized: 0, retained: [], touched: [], filesToDelete: [] }),
      },
    }

    for (const planHash of [null, 'forged-digest-value'] as const) {
      const result = await executeSubjectErasure(
        {
          run: makeRun({ erasurePolicy: 'strict', planHash }),
          subjectRequest: { subjects: [personA], identifiers: [] },
          registry,
        },
        {
          container: {} as any,
          resolveHandler: (dc) => handlers[dc.handler] ?? null,
          beginEffects,
        },
      )
      expect(result.status).toBe('refused')
      expect(result.errorCode).toBe('plan_stale')
      expect(result.report).toBeNull()
    }
    expect(beginEffects).not.toHaveBeenCalled()
    expect(lockSubject).not.toHaveBeenCalled()
    expect(applyMutation).not.toHaveBeenCalled()
  })

  it('keeps resumed incomplete runs incomplete without new domain writes or certificate when coverage becomes unknown', async () => {
    const uncoveredRegistry = buildSubjectPrivacyRegistry(
      [...modules, { id: 'fixture_uncovered' }],
      undefined,
      {
        activeTables: [
          { tableName: 'sales_orders', moduleId: 'sales' },
          { tableName: 'customer_entities', moduleId: 'customers' },
          { tableName: 'customer_people', moduleId: 'customers' },
          { tableName: 'fixture_uncovered_records', moduleId: 'fixture_uncovered' },
        ],
        requireOrmMetadata: true,
      },
    )

    const lockSubject = jest.fn()
    const domainWrite = jest.fn()
    const postEraseSpy = jest.fn(async (ctx) => ({
      deleted: ctx.deletedRefs.length,
      anonymized: 0,
      retained: [],
      touched: [],
      filesToDelete: [],
    }))
    const handlers: Record<string, PrivacyOperationHandler> = {
      salesPrivacyHandler: { eraseSubject: domainWrite },
      customersPrivacyHandler: { lockSubject, eraseSubject: domainWrite },
      searchPrivacyHandler: { postErase: postEraseSpy },
    }

    const committedRef = { entityType: 'sales:sales_order', recordId: 'ord-1', organizationId: orgId }
    const resumed = await executeSubjectErasure(
      {
        run: makeRun({ erasurePolicy: 'strict' }),
        subjectRequest: { subjects: [personA], identifiers: [] },
        registry: uncoveredRegistry,
        existingCheckpoint: {
          version: 1,
          via: 'api',
          effectsStarted: true,
          domainEffectsCommitted: true,
          lockedSubjects: [],
          escalatedSubjects: [],
          touchedRefs: [committedRef],
          deletedRefs: [committedRef],
          anonymizedRefs: [],
          filesToDelete: [],
          receiptWatermark: 1,
          cleanupWatermark: 0,
        },
      },
      {
        container: {} as any,
        resolveHandler: (dc) => handlers[dc.handler] ?? null,
      },
    )

    expect(resumed.status).toBe('incomplete')
    expect(resumed.errorCode).toBe('coverage_unknown')
    expect(resumed.report).toBeNull()
    expect(resumed.scrubbedSubjectRequest).toBeNull()
    expect(resumed.blockers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          moduleId: 'fixture_uncovered',
          table: 'fixture_uncovered_records',
          reason: 'coverage_unknown',
          canFallbackAnonymize: false,
        }),
      ]),
    )
    expect(lockSubject).not.toHaveBeenCalled()
    expect(domainWrite).not.toHaveBeenCalled()
    // Cleanup still runs for already-committed refs with empty subjects
    expect(postEraseSpy).toHaveBeenCalledTimes(1)
    expect(postEraseSpy).toHaveBeenCalledWith(
      expect.objectContaining({ subjects: [], deletedRefs: [committedRef] }),
      expect.objectContaining({ dryRun: false }),
    )
  })

  it('executes subject erasure and post_erase cleanup when legacy callers omit SubjectPrivacyRegistry.subjectKinds', async () => {
    const built = buildSubjectPrivacyRegistry(modules)
    const { subjectKinds: _omitted, ...legacyRegistry } = built
    const seenPostSubjects: unknown[] = []
    const noopResult = { deleted: 1, anonymized: 0, retained: [], touched: [], filesToDelete: [] }
    const handlers: Record<string, PrivacyOperationHandler> = {
      salesPrivacyHandler: { eraseSubject: async () => ({ ...noopResult, deleted: 0 }) },
      customersPrivacyHandler: { eraseSubject: async () => noopResult },
      searchPrivacyHandler: {
        postErase: async (ctx, options) => {
          if (!options.dryRun) seenPostSubjects.push(...ctx.subjects)
          return { deleted: 0, anonymized: 1, retained: [], touched: [], filesToDelete: [] }
        },
      },
    }
    const run = await confirmedRun(makeRun(), built, handlers, [personA])

    await expect(
      executeSubjectErasure(
        {
          run,
          registry: legacyRegistry,
          subjectRequest: { subjects: [{ kind: 'sales:sales_order', id: personA.id }], identifiers: [] },
        },
        {
          container: {} as any,
          resolveHandler: (dataClass) => handlers[dataClass.handler] ?? null,
        },
      ),
    ).rejects.toMatchObject({ code: 'unknown_subject_kind' })

    const result = await executeSubjectErasure(
      {
        run,
        registry: legacyRegistry,
        subjectRequest: { subjects: [personA], identifiers: [] },
      },
      {
        container: {} as any,
        resolveHandler: (dataClass) => handlers[dataClass.handler] ?? null,
      },
    )

    expect(result.status).toBe('completed')
    expect(seenPostSubjects).toEqual([{ kind: personA.kind, id: personA.id }])
  })
})
