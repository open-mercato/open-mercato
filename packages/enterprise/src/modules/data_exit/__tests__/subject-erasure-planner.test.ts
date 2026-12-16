import { asValue, createContainer } from 'awilix'
import {
  buildCanonicalSubjectKeys,
  buildCoverageUnknownBlockers,
  buildErasureConfirmationPhrase,
  createPlanHashToken,
  previewBatchSubjectErasure,
  previewSubjectErasure,
  verifyPlanHashToken,
} from '../lib/subjectErasurePlanner'
import {
  buildSubjectPrivacyRegistry,
  getOrderedErasureClasses,
  isPrivacyCoverageComplete,
  resolvePostEraseHandler,
  resolvePrivacyHandler,
  type PrivacyOperationHandler,
} from '../lib/subjectRegistry'

describe('subject erasure planner and registry', () => {
  const tenantId = '00000000-0000-4000-8000-000000000001'
  const orgId = '00000000-0000-4000-8000-000000000010'
  const actorUserId = '00000000-0000-4000-8000-000000000099'
  const personA = { kind: 'customers:person', id: '00000000-0000-4000-8000-000000000101' }
  const personB = { kind: 'customers:person', id: '00000000-0000-4000-8000-000000000102' }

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
            identifierKinds: ['email', 'person_id'],
          },
        ],
      },
    },
    {
      id: 'export_only',
      privacy: {
        dataClasses: [
          {
            id: 'export_only.notes',
            subjectKinds: ['customers:person'],
            tables: ['export_only_notes'],
            handler: 'exportOnlyHandler',
            eraseMode: 'delete' as const,
            erasePhase: 'dependant' as const,
            eraseOrder: 60,
          },
        ],
      },
    },
    {
      id: 'audit_logs',
      privacy: {
        dataClasses: [
          {
            id: 'audit_logs.action_logs',
            subjectKinds: [],
            tables: ['action_logs'],
            handler: 'auditLogsPrivacyHandler',
            eraseMode: 'anonymize' as const,
            erasePhase: 'post_erase' as const,
            eraseOrder: 30,
            capabilities: ['post_erase'] as ['post_erase'],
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

  it('orders classes strictly as dependant -> root -> post_erase by (eraseOrder, id)', () => {
    const registry = buildSubjectPrivacyRegistry(modules)
    const ordered = getOrderedErasureClasses(registry)
    expect(ordered.dependants.map((c) => c.id)).toEqual(['sales.orders', 'export_only.notes'])
    expect(ordered.roots.map((c) => c.id)).toEqual(['customers.people'])
    expect(ordered.postErase.map((c) => c.id)).toEqual(['audit_logs.action_logs', 'search.indexes'])
  })

  it('resolves legacy export handlers and post-erase-only handlers for their supported operations', async () => {
    const container = createContainer()
    const exportSubject = jest.fn(async () => ({ sections: [] }))
    const postErase = jest.fn(async () => ({
      deleted: 0,
      anonymized: 0,
      retained: [],
      touched: [],
      filesToDelete: [],
    }))
    container.register({
      legacyHandler: asValue({ exportSubject }),
      cleanupHandler: asValue({ postErase }),
    })

    const legacy = resolvePrivacyHandler(container, { handler: 'legacyHandler' })
    if (!legacy) throw new Error('[internal] Legacy privacy handler could not be resolved')
    const request = { scope: { tenantId, organizationId: orgId }, subject: personA, lookup: {} }
    await expect(legacy.exportSubject(request)).resolves.toEqual({ sections: [] })
    expect(exportSubject).toHaveBeenCalledWith(request)
    expect(resolvePostEraseHandler(container, { handler: 'cleanupHandler' })?.postErase).toBe(postErase)
    expect(resolvePrivacyHandler(container, { handler: 'cleanupHandler' })).toBeNull()
  })

  it('builds non-PII canonical subject keys and confirmation phrases', () => {
    const registry = buildSubjectPrivacyRegistry(modules)
    const keys = buildCanonicalSubjectKeys({
      tenantId,
      subjects: [personA],
      verifiedIdentifiers: [{ kind: 'email', value: '  Jane@Example.com ' }],
      normalizeModes: registry.normalizeModes,
    })
    expect(keys).toHaveLength(2)
    expect(keys.some((k) => k === `subject:customers:person:${personA.id}`)).toBe(true)
    expect(keys.join(' ')).not.toContain('jane@example.com')
    expect(buildErasureConfirmationPhrase({ mode: 'anonymize', subjectCount: 1 })).toBe('ANONYMIZE 1 SUBJECT')
    expect(buildErasureConfirmationPhrase({ mode: 'hard_delete', subjectCount: 2 })).toBe(
      'PERMANENTLY DELETE 2 SUBJECTS',
    )
  })

  it('runs three-stage dry-run preview with selective per-subject fallback_anonymize escalation', async () => {
    const registry = buildSubjectPrivacyRegistry(modules)
    const callOrder: string[] = []
    const rootModes: Record<string, string> = {}

    const handlers: Record<string, PrivacyOperationHandler> = {
      salesPrivacyHandler: {
        exportSubject: async () => ({ sections: [] }),
        eraseSubject: async (req, opts) => {
          callOrder.push(`dep:${req.subject?.id}`)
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
              blockers:
                opts.mode === 'hard_delete' && !opts.fallbackToAnonymize
                  ? [
                      {
                        table: 'sales_orders',
                        reason: 'legal_retention',
                        count: 1,
                        canFallbackAnonymize: true,
                        subject: personA,
                        requiresRootRef: personA,
                      },
                    ]
                  : [],
              touched: [{ entityType: 'sales:sales_order', recordId: 'order-1', organizationId: orgId }],
              anonymizedRefs: [{ entityType: 'sales:sales_order', recordId: 'order-1', organizationId: orgId }],
              filesToDelete: [],
            }
          }
          return { deleted: 0, anonymized: 0, retained: [], touched: [], filesToDelete: [], blockers: [] }
        },
      },
      exportOnlyHandler: {
        exportSubject: async () => ({ sections: [] }),
        countSubject: async () => ({ sections: [], files: 0 }),
      },
      customersPrivacyHandler: {
        exportSubject: async () => ({ sections: [] }),
        eraseSubject: async (req, opts) => {
          callOrder.push(`root:${req.subject?.id}:${opts.mode}`)
          rootModes[req.subject!.id] = opts.mode!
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
      auditLogsPrivacyHandler: {
        exportSubject: async () => ({ sections: [] }),
        postErase: async (ctx) => {
          callOrder.push(`post:audit:${ctx.touchedRefs.length}`)
          return { deleted: 0, anonymized: ctx.touchedRefs.length, retained: [], touched: [], filesToDelete: [], blockers: [] }
        },
      },
      searchPrivacyHandler: {
        exportSubject: async () => ({ sections: [] }),
        postErase: async (ctx) => {
          callOrder.push(`post:search:${ctx.deletedRefs.length}:${ctx.anonymizedRefs.length}`)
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

    const strictPreview = await previewSubjectErasure(
      { container: {} as any, registry, resolveHandler: (dc) => handlers[dc.handler] ?? null, secret: 'test-secret' },
      {
        scope: { tenantId, organizationId: orgId },
        actorUserId,
        mode: 'hard_delete',
        hardDeletePolicy: 'strict',
        target: { subjects: [personA, personB] },
      },
    )
    expect(strictPreview.canApply).toBe(false)
    expect(strictPreview.blockers).toHaveLength(1)
    expect(strictPreview.blockers[0].reason).toBe('legal_retention')
    // export_only handler with 0 count is verified zero_match, not handler_unsupported
    expect(strictPreview.classes.find((c) => c.classId === 'export_only.notes')?.status).toBe('zero_match')

    callOrder.length = 0
    const fallbackPreview = await previewSubjectErasure(
      { container: {} as any, registry, resolveHandler: (dc) => handlers[dc.handler] ?? null, secret: 'test-secret' },
      {
        scope: { tenantId, organizationId: orgId },
        actorUserId,
        mode: 'hard_delete',
        hardDeletePolicy: 'fallback_anonymize',
        target: { subjects: [personA, personB] },
      },
    )
    expect(fallbackPreview.canApply).toBe(true)
    expect(rootModes[personA.id]).toBe('anonymize')
    expect(rootModes[personB.id]).toBe('hard_delete')
    expect(callOrder).toEqual([
      `dep:${personA.id}`,
      `dep:${personB.id}`,
      `root:${personA.id}:anonymize`,
      `root:${personB.id}:hard_delete`,
      'post:audit:3',
      'post:search:1:2',
    ])

    const verified = verifyPlanHashToken(
      fallbackPreview.planHash,
      {
        purpose: 'submit',
        tenantId,
        organizationId: orgId,
        actorUserId,
        mode: 'hard_delete',
        hardDeletePolicy: 'fallback_anonymize',
        digest: fallbackPreview.planDigest,
      },
      { secret: 'test-secret' },
    )
    expect(verified.ok).toBe(true)

    const wrongActor = verifyPlanHashToken(
      fallbackPreview.planHash,
      {
        purpose: 'submit',
        tenantId,
        organizationId: orgId,
        actorUserId: 'other-actor',
        mode: 'hard_delete',
        hardDeletePolicy: 'fallback_anonymize',
      },
      { secret: 'test-secret' },
    )
    expect(wrongActor).toEqual({ ok: false, reason: 'mismatch' })
  })

  it('blocks with handler_unsupported when an export-only class has matching rows', async () => {
    const registry = buildSubjectPrivacyRegistry(modules)
    const handlers: Record<string, PrivacyOperationHandler> = {
      exportOnlyHandler: {
        exportSubject: async () => ({ sections: [] }),
        countSubject: async () => ({ sections: [{ key: 'notes', records: 3 }], files: 0 }),
      },
      salesPrivacyHandler: {
        exportSubject: async () => ({ sections: [] }),
        eraseSubject: async () => ({ deleted: 0, anonymized: 0, retained: [], blockers: [], touched: [], filesToDelete: [] }),
      },
      customersPrivacyHandler: {
        exportSubject: async () => ({ sections: [] }),
        eraseSubject: async () => ({ deleted: 0, anonymized: 1, retained: [], blockers: [], touched: [], filesToDelete: [] }),
      },
      auditLogsPrivacyHandler: {
        exportSubject: async () => ({ sections: [] }),
        postErase: async () => ({ deleted: 0, anonymized: 0, retained: [], blockers: [], touched: [], filesToDelete: [] }),
      },
      searchPrivacyHandler: {
        exportSubject: async () => ({ sections: [] }),
        postErase: async () => ({ deleted: 0, anonymized: 0, retained: [], blockers: [], touched: [], filesToDelete: [] }),
      },
    }

    const preview = await previewSubjectErasure(
      { container: {} as any, registry, resolveHandler: (dc) => handlers[dc.handler] ?? null, secret: 'test-secret' },
      {
        scope: { tenantId, organizationId: orgId },
        actorUserId,
        mode: 'anonymize',
        target: { subjects: [personA] },
      },
    )
    expect(preview.canApply).toBe(false)
    expect(preview.blockers.some((b) => b.reason === 'handler_unsupported' && b.classId === 'export_only.notes')).toBe(
      true,
    )
  })

  it('detects expired and tampered planHash tokens and builds batch previews', async () => {
    const now = new Date('2026-12-11T12:00:00.000Z')
    const token = createPlanHashToken(
      {
        purpose: 'submit',
        digest: 'abc',
        tenantId,
        organizationId: null,
        actorUserId,
        mode: 'anonymize',
        hardDeletePolicy: 'strict',
        subjectKeys: [],
        exp: now.getTime() - 1000,
      },
      'sec',
    )
    expect(
      verifyPlanHashToken(
        token,
        {
          purpose: 'submit',
          tenantId,
          organizationId: null,
          actorUserId,
          mode: 'anonymize',
          hardDeletePolicy: 'strict',
        },
        { now, secret: 'sec' },
      ),
    ).toEqual({ ok: false, reason: 'expired' })

    expect(
      verifyPlanHashToken(
        `${token}tampered`,
        {
          purpose: 'submit',
          tenantId,
          organizationId: null,
          actorUserId,
          mode: 'anonymize',
          hardDeletePolicy: 'strict',
        },
        { now, secret: 'sec' },
      ),
    ).toEqual({ ok: false, reason: 'invalid' })

    const registry = buildSubjectPrivacyRegistry(modules)
    const handlers: Record<string, PrivacyOperationHandler> = {
      salesPrivacyHandler: {
        exportSubject: async () => ({ sections: [] }),
        eraseSubject: async (req) => ({
          deleted: 0,
          anonymized: 0,
          retained: [],
          touched: [],
          filesToDelete: [],
          blockers:
            req.subject?.id === personA.id
              ? [
                  {
                    table: 'sales_orders',
                    reason: 'open_case',
                    count: 1,
                    canFallbackAnonymize: false,
                  },
                ]
              : [],
        }),
      },
      exportOnlyHandler: {
        exportSubject: async () => ({ sections: [] }),
        countSubject: async () => ({ sections: [], files: 0 }),
      },
      customersPrivacyHandler: {
        exportSubject: async () => ({ sections: [] }),
        eraseSubject: async () => ({ deleted: 1, anonymized: 0, retained: [], blockers: [], touched: [], filesToDelete: [] }),
      },
      auditLogsPrivacyHandler: {
        exportSubject: async () => ({ sections: [] }),
        postErase: async () => ({ deleted: 0, anonymized: 0, retained: [], blockers: [], touched: [], filesToDelete: [] }),
      },
      searchPrivacyHandler: {
        exportSubject: async () => ({ sections: [] }),
        postErase: async () => ({ deleted: 0, anonymized: 0, retained: [], blockers: [], touched: [], filesToDelete: [] }),
      },
    }

    const batch = await previewBatchSubjectErasure(
      { container: {} as any, registry, resolveHandler: (dc) => handlers[dc.handler] ?? null, secret: 'sec' },
      {
        scope: { tenantId, organizationId: orgId },
        actorUserId,
        mode: 'hard_delete',
        hardDeletePolicy: 'strict',
        subjects: [personA, personB],
      },
    )
    expect(batch.eligibleCount).toBe(1)
    expect(batch.blockedCount).toBe(1)
    expect(batch.items[0].canApply).toBe(false)
    expect(batch.items[1].canApply).toBe(true)
  })

  it('fails closed in production when no plan signing secret env var is configured', () => {
    const saved = {
      NODE_ENV: process.env.NODE_ENV,
      DATA_EXIT_PLAN_SECRET: process.env.DATA_EXIT_PLAN_SECRET,
      AUTH_SECRET: process.env.AUTH_SECRET,
      JWT_SECRET: process.env.JWT_SECRET,
      NEXTAUTH_SECRET: process.env.NEXTAUTH_SECRET,
      TENANT_DATA_ENCRYPTION_KEY: process.env.TENANT_DATA_ENCRYPTION_KEY,
    }
    try {
      ;(process.env as Record<string, string | undefined>).NODE_ENV = 'production'
      delete process.env.DATA_EXIT_PLAN_SECRET
      delete process.env.AUTH_SECRET
      delete process.env.JWT_SECRET
      delete process.env.NEXTAUTH_SECRET
      delete process.env.TENANT_DATA_ENCRYPTION_KEY
      expect(() =>
        createPlanHashToken({
          purpose: 'submit',
          digest: 'abc',
          tenantId,
          organizationId: null,
          actorUserId,
          mode: 'anonymize',
          hardDeletePolicy: 'strict',
          subjectKeys: [],
          exp: Date.now() + 60_000,
        }),
      ).toThrow('plan_signing_key_unconfigured')
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete (process.env as Record<string, string | undefined>)[k]
        else (process.env as Record<string, string | undefined>)[k] = v
      }
    }
  })

  it('detects uncovered active ORM tables, exempts declared exemptTables, and fails closed when required ORM metadata is unavailable', () => {
    const modulesWithExemptions = [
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
            },
          ],
          exemptTables: {
            customer_metadata_cache: { reason: 'Non-personal configuration cache' },
          },
        },
      },
      { id: 'fixture_uncovered' },
    ]

    const ormSource = {
      getMetadata: () => ({
        getAll: () =>
          new Map([
            ['CustomerEntity', { tableName: 'customer_entities', path: '/app/modules/customers/data/entities.ts' }],
            ['CustomerPerson', { tableName: 'customer_people', path: '/app/modules/customers/data/entities.ts' }],
            ['CustomerCache', { tableName: 'customer_metadata_cache', path: '/app/modules/customers/data/entities.ts' }],
            ['CustomerSecretNote', { tableName: 'customer_secret_notes', path: '/app/modules/customers/data/entities.ts' }],
            ['FixtureRecord', { tableName: 'fixture_uncovered_records', path: '/app/modules/fixture_uncovered/data/entities.ts' }],
            ['UnmappedRecord', { tableName: 'orphan_custom_records' }],
            ['AbstractBase', { tableName: 'ignored_abstract', abstract: true }],
            ['Migrations', { tableName: 'mikro_orm_migrations' }],
          ]),
      }),
    }

    const incomplete = buildSubjectPrivacyRegistry(modulesWithExemptions, undefined, {
      orm: ormSource,
      requireOrmMetadata: true,
    })
    expect(incomplete.ormMetadataChecked).toBe(true)
    expect(incomplete.coverageStatus).toBe('incomplete')
    expect(isPrivacyCoverageComplete(incomplete)).toBe(false)
    expect(incomplete.notCovered).toEqual([
      { moduleId: '_unmapped', reason: 'uncovered_table', tables: ['orphan_custom_records'] },
      { moduleId: 'customers', reason: 'uncovered_table', tables: ['customer_secret_notes'] },
      { moduleId: 'fixture_uncovered', reason: 'no_privacy_declaration', tables: ['fixture_uncovered_records'] },
    ])

    const completeOrm = {
      getMetadata: () => ({
        getAll: () =>
          new Map([
            ['CustomerEntity', { tableName: 'customer_entities', path: '/app/modules/customers/data/entities.ts' }],
            ['CustomerPerson', { tableName: 'customer_people', path: '/app/modules/customers/data/entities.ts' }],
            ['CustomerCache', { tableName: 'customer_metadata_cache', path: '/app/modules/customers/data/entities.ts' }],
          ]),
      }),
    }
    const complete = buildSubjectPrivacyRegistry([modulesWithExemptions[0]], undefined, {
      orm: completeOrm,
      requireOrmMetadata: true,
    })
    expect(complete.ormMetadataChecked).toBe(true)
    expect(complete.coverageStatus).toBe('complete')
    expect(isPrivacyCoverageComplete(complete)).toBe(true)
    expect(complete.notCovered).toEqual([])

    const unavailable = buildSubjectPrivacyRegistry([modulesWithExemptions[0]], undefined, {
      orm: {},
      requireOrmMetadata: true,
    })
    expect(unavailable.ormMetadataChecked).toBe(false)
    expect(unavailable.coverageStatus).toBe('incomplete')
    expect(unavailable.notCovered).toEqual([{ moduleId: 'data_exit', reason: 'orm_metadata_unavailable' }])
  })

  it.each([
    ['anonymize', 'strict'],
    ['hard_delete', 'strict'],
    ['hard_delete', 'fallback_anonymize'],
  ] as const)(
    'blocks %s (%s) with coverage_unknown when any module or active ORM table is uncovered and invalidates planDigest',
    async (mode, hardDeletePolicy) => {
      const cleanRegistry = buildSubjectPrivacyRegistry([modules[1]], undefined, {
        activeTables: [
          { tableName: 'customer_entities', moduleId: 'customers' },
          { tableName: 'customer_people', moduleId: 'customers' },
        ],
        requireOrmMetadata: true,
      })
      const uncoveredRegistry = buildSubjectPrivacyRegistry(
        [modules[1], { id: 'fixture_uncovered' }],
        undefined,
        {
          activeTables: [
            { tableName: 'customer_entities', moduleId: 'customers' },
            { tableName: 'customer_people', moduleId: 'customers' },
            { tableName: 'fixture_uncovered_records', moduleId: 'fixture_uncovered' },
          ],
          requireOrmMetadata: true,
        },
      )

      const handlers: Record<string, PrivacyOperationHandler> = {
        customersPrivacyHandler: {
          exportSubject: async () => ({ sections: [] }),
          eraseSubject: async (_req, opts) => ({
            deleted: opts.mode === 'hard_delete' ? 1 : 0,
            anonymized: opts.mode === 'anonymize' ? 1 : 0,
            retained: [],
            touched: [{ entityType: 'customers:customer_entity', recordId: personA.id, organizationId: orgId }],
            filesToDelete: [],
          }),
        },
      }

      const cleanPreview = await previewSubjectErasure(
        { container: {} as any, registry: cleanRegistry, resolveHandler: (dc) => handlers[dc.handler] ?? null, secret: 'sec' },
        { scope: { tenantId, organizationId: orgId }, actorUserId, mode, hardDeletePolicy, target: { subjects: [personA] } },
      )
      expect(cleanPreview.canApply).toBe(true)
      expect(cleanPreview.blockers).toEqual([])
      expect(cleanPreview.notCovered).toEqual([])

      const blockedPreview = await previewSubjectErasure(
        { container: {} as any, registry: uncoveredRegistry, resolveHandler: (dc) => handlers[dc.handler] ?? null, secret: 'sec' },
        { scope: { tenantId, organizationId: orgId }, actorUserId, mode, hardDeletePolicy, target: { subjects: [personA] } },
      )
      expect(blockedPreview.canApply).toBe(false)
      expect(blockedPreview.notCovered).toEqual([
        { moduleId: 'fixture_uncovered', reason: 'no_privacy_declaration', tables: ['fixture_uncovered_records'] },
      ])
      expect(blockedPreview.blockers).toEqual([
        {
          classId: 'fixture_uncovered.coverage',
          moduleId: 'fixture_uncovered',
          table: 'fixture_uncovered_records',
          count: 1,
          reason: 'coverage_unknown',
          canFallbackAnonymize: false,
          detailKey: 'data_exit.erasure.coverageReasons.no_privacy_declaration',
        },
      ])
      expect(blockedPreview.totals.blockers).toBe(1)
      expect(blockedPreview.planDigest).not.toBe(cleanPreview.planDigest)

      // Stale clean preview planHash is rejected against the now-uncovered planDigest
      const staleVerify = verifyPlanHashToken(
        cleanPreview.planHash,
        {
          purpose: 'submit',
          tenantId,
          organizationId: orgId,
          actorUserId,
          mode,
          hardDeletePolicy,
          digest: blockedPreview.planDigest,
        },
        { secret: 'sec' },
      )
      expect(staleVerify).toEqual({ ok: false, reason: 'mismatch' })

      // Batch preview also blocks every subject when coverage is incomplete
      const batchBlocked = await previewBatchSubjectErasure(
        { container: {} as any, registry: uncoveredRegistry, resolveHandler: (dc) => handlers[dc.handler] ?? null, secret: 'sec' },
        { scope: { tenantId, organizationId: orgId }, actorUserId, mode, hardDeletePolicy, subjects: [personA, personB] },
      )
      expect(batchBlocked.eligibleCount).toBe(0)
      expect(batchBlocked.blockedCount).toBe(2)
      expect(batchBlocked.notCovered).toEqual(blockedPreview.notCovered)
      expect(batchBlocked.items.every((item) => !item.canApply && item.blockers[0]?.reason === 'coverage_unknown')).toBe(true)

      // Even an incomplete registry with an empty notCovered array fails closed
      expect(buildCoverageUnknownBlockers({ notCovered: [], coverageStatus: 'incomplete' })).toEqual([
        expect.objectContaining({ reason: 'coverage_unknown', canFallbackAnonymize: false }),
      ])
    },
  )

  it('always evaluates alwaysEvaluateOnErasure classes on identifier-only erasures regardless of identifier kind', async () => {
    const registry = buildSubjectPrivacyRegistry([
      {
        id: 'customers',
        privacy: {
          dataClasses: [
            {
              id: 'customers.people',
              subjectKinds: ['customers:person'],
              tables: ['customer_entities'],
              handler: 'customersPrivacyHandler',
              eraseMode: 'delete' as const,
              erasePhase: 'root' as const,
              capabilities: ['export', 'erase'] as const,
              identifierKinds: ['email', 'person_id'],
            },
          ],
        },
      },
      {
        id: 'entities',
        privacy: {
          dataClasses: [
            {
              id: 'entities.custom_entity_records',
              subjectKinds: ['customers:person'],
              tables: ['custom_entities_storage'],
              handler: 'entitiesCustomRecordsPrivacyHandler',
              eraseMode: 'delete' as const,
              erasePhase: 'dependant' as const,
              capabilities: ['export', 'erase'] as const,
              identifierKinds: ['person_id'],
              alwaysEvaluateOnErasure: true,
            },
          ],
        },
      },
    ])

    const customRecordsErase = jest.fn(async () => ({
      deleted: 0,
      anonymized: 0,
      retained: [],
      touched: [],
      filesToDelete: [],
      blockers: [
        {
          table: 'custom_entities_storage',
          count: 1,
          reason: 'coverage_unknown' as const,
          canFallbackAnonymize: false,
          detailKey: 'entities.privacy.customEntities.unclassified',
        },
      ],
    }))

    const handlers: Record<string, any> = {
      customersPrivacyHandler: {
        findSubjects: async () => [],
        exportSubject: async () => ({ sections: [] }),
        eraseSubject: async () => ({ deleted: 0, anonymized: 0, retained: [], touched: [], filesToDelete: [], blockers: [] }),
      },
      entitiesCustomRecordsPrivacyHandler: {
        exportSubject: async () => ({ sections: [] }),
        eraseSubject: customRecordsErase,
      },
    }

    // Identifier-only erasure with email (NOT declared in entities.custom_entity_records.identifierKinds)
    // MUST still invoke entities.custom_entity_records and fail closed on unclassified storage!
    const preview = await previewSubjectErasure(
      { container: {} as any, registry, resolveHandler: (dc) => handlers[dc.handler] ?? null, secret: 'sec' },
      {
        scope: { tenantId, organizationId: orgId },
        actorUserId,
        mode: 'hard_delete',
        hardDeletePolicy: 'strict',
        target: { verifiedIdentifiers: [{ kind: 'email', value: 'guest@example.com' }] },
      },
    )

    expect(customRecordsErase).toHaveBeenCalledTimes(1)
    expect(preview.canApply).toBe(false)
    expect(preview.blockers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          classId: 'entities.custom_entity_records',
          reason: 'coverage_unknown',
          canFallbackAnonymize: false,
        }),
      ]),
    )
  })

  it('rejects forged subject kinds in previewSubjectErasure and previewBatchSubjectErasure and filters postErase subjects by class subjectKinds', async () => {
    const seenPostSubjects: Record<string, unknown[]> = {}
    const modulesWithScopedPost = [
      ...modules,
      {
        id: 'auth',
        privacy: {
          dataClasses: [
            {
              id: 'auth.users',
              subjectKinds: ['auth:user'],
              tables: ['users'],
              handler: 'authPrivacyHandler',
              eraseMode: 'delete' as const,
              erasePhase: 'root' as const,
              eraseOrder: 100,
              capabilities: ['export', 'erase'] as ('export' | 'erase')[],
            },
          ],
        },
      },
      {
        id: 'scoped_post',
        privacy: {
          dataClasses: [
            {
              id: 'scoped_post.cleanup',
              subjectKinds: ['auth:user'],
              tables: ['scoped_cleanup'],
              handler: 'scopedPostHandler',
              eraseMode: 'delete' as const,
              erasePhase: 'post_erase' as const,
              eraseOrder: 60,
              capabilities: ['post_erase'] as ['post_erase'],
            },
          ],
        },
      },
    ]
    const registry = buildSubjectPrivacyRegistry(modulesWithScopedPost)
    expect(Array.from(registry.subjectKinds).sort()).toEqual(['auth:user', 'customers:person'])

    const forged = { kind: 'sales:sales_order', id: '00000000-0000-4000-8000-000000000999' }
    await expect(
      previewSubjectErasure(
        { container: {} as any, registry, resolveHandler: () => null, secret: 'sec' },
        { scope: { tenantId, organizationId: orgId }, actorUserId, mode: 'anonymize', target: { subjects: [forged] } },
      ),
    ).rejects.toMatchObject({ code: 'unknown_subject_kind' })

    await expect(
      previewBatchSubjectErasure(
        { container: {} as any, registry, resolveHandler: () => null, secret: 'sec' },
        { scope: { tenantId, organizationId: orgId }, actorUserId, mode: 'anonymize', subjects: [forged] },
      ),
    ).rejects.toMatchObject({ code: 'unknown_subject_kind' })

    const noopErase = async () => ({ deleted: 0, anonymized: 0, retained: [], blockers: [], touched: [], filesToDelete: [] })
    const handlers: Record<string, PrivacyOperationHandler> = {
      salesPrivacyHandler: { exportSubject: async () => ({ sections: [] }), eraseSubject: noopErase },
      customersPrivacyHandler: { exportSubject: async () => ({ sections: [] }), eraseSubject: noopErase },
      authPrivacyHandler: { exportSubject: async () => ({ sections: [] }), eraseSubject: noopErase },
      exportOnlyHandler: { exportSubject: async () => ({ sections: [] }), countSubject: async () => ({ sections: [], files: 0 }) },
      auditLogsPrivacyHandler: {
        exportSubject: async () => ({ sections: [] }),
        postErase: async (ctx) => {
          seenPostSubjects['audit'] = ctx.subjects
          return noopErase()
        },
      },
      searchPrivacyHandler: { exportSubject: async () => ({ sections: [] }), postErase: noopErase },
      scopedPostHandler: {
        exportSubject: async () => ({ sections: [] }),
        postErase: async (ctx) => {
          seenPostSubjects['scoped'] = ctx.subjects
          return noopErase()
        },
      },
    }

    await previewSubjectErasure(
      { container: {} as any, registry, resolveHandler: (dc) => handlers[dc.handler] ?? null, secret: 'sec' },
      { scope: { tenantId, organizationId: orgId }, actorUserId, mode: 'anonymize', target: { subjects: [personA] } },
    )
    expect(seenPostSubjects['audit']).toEqual([personA])
    expect(seenPostSubjects['scoped']).toEqual([])

    // Legacy caller constructing SubjectPrivacyRegistry without the optional subjectKinds cache
    const { subjectKinds: _omitted, ...legacyRegistry } = registry
    seenPostSubjects['audit'] = []
    seenPostSubjects['scoped'] = []
    await expect(
      previewSubjectErasure(
        { container: {} as any, registry: legacyRegistry, resolveHandler: () => null, secret: 'sec' },
        { scope: { tenantId, organizationId: orgId }, actorUserId, mode: 'anonymize', target: { subjects: [forged] } },
      ),
    ).rejects.toMatchObject({ code: 'unknown_subject_kind' })

    await previewSubjectErasure(
      { container: {} as any, registry: legacyRegistry, resolveHandler: (dc) => handlers[dc.handler] ?? null, secret: 'sec' },
      { scope: { tenantId, organizationId: orgId }, actorUserId, mode: 'anonymize', target: { subjects: [personA] } },
    )
    expect(seenPostSubjects['audit']).toEqual([personA])
    expect(seenPostSubjects['scoped']).toEqual([])
  })
})
