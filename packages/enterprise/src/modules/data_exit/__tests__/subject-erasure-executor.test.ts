import type { PrivacyHandler } from '@open-mercato/shared/modules/privacy'
import type { DataExitRun } from '../data/entities'
import { processDataExitRun, type RunWorkerPorts } from '../lib/runWorker'
import {
  computeCertificateSha256,
  executeSubjectErasure,
} from '../lib/subjectErasureExecutor'
import { buildSubjectPrivacyRegistry } from '../lib/subjectRegistry'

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

  it('refuses cleanly on pre-flight TOCTOU drift without calling lockSubject or domain writes', async () => {
    const registry = buildSubjectPrivacyRegistry(modules)
    const lockMock = jest.fn()
    const applyMock = jest.fn()

    const handlers: Record<string, PrivacyHandler> = {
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

    const handlers: Record<string, PrivacyHandler> = {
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
        run: makeRun(),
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

    const handlers: Record<string, PrivacyHandler> = {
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
        run: makeRun({ erasurePolicy: 'strict' }),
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
})
