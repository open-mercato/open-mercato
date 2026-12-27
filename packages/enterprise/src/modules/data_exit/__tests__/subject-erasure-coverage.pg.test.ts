/** @jest-environment node */
import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { EntitySchema } from '@mikro-orm/core'
import { MikroORM } from '@mikro-orm/postgresql'
import { asValue, createContainer } from 'awilix'
import type { StartedTestContainer } from 'testcontainers'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { getEntityIds, registerEntityIds } from '@open-mercato/shared/lib/encryption/entityIds'
import { getModules, registerModules } from '@open-mercato/shared/lib/modules/registry'
import type { Module } from '@open-mercato/shared/modules/registry'
import { DataExitPart, DataExitPartFile, DataExitRun, DataExitRunItem } from '../data/entities'
import dataExitPrivacy from '../privacy'
import { resolveDataExitConfig } from '../lib/config'
import { createDbRunPorts } from '../lib/runService'
import { processDataExitRun } from '../lib/runWorker'
import { executeSubjectErasure } from '../lib/subjectErasureExecutor'
import { createDataExitSubjectErasureService, ErasureBlockedError } from '../lib/subjectErasureService'
import { estimateSubjects } from '../lib/subjectEstimator'
import { executeSubjectExport, type SubjectExportDocument } from '../lib/subjectExecutor'
import { buildSubjectPrivacyRegistry } from '../lib/subjectRegistry'
import { DataExitError } from '../lib/tableJsonExporter'
import { readZip } from './helpers/zip-reader'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

interface FixtureUncoveredRecord {
  id: string
  tenantId: string
  organizationId: string | null
  subjectEmail: string
}

interface FixturePartialCoveredRecord {
  id: string
  tenantId: string
}

interface FixturePartialUncoveredRecord {
  id: string
  tenantId: string
}

const FixtureUncoveredRecordSchema = new EntitySchema<FixtureUncoveredRecord>({
  name: 'FixtureUncoveredRecord',
  tableName: 'fixture_uncovered_records',
  properties: {
    id: { type: 'uuid', primary: true },
    tenantId: { type: 'uuid', fieldName: 'tenant_id' },
    organizationId: { type: 'uuid', fieldName: 'organization_id', nullable: true },
    subjectEmail: { type: 'string', fieldName: 'subject_email' },
  },
})

const FixturePartialCoveredSchema = new EntitySchema<FixturePartialCoveredRecord>({
  name: 'FixturePartialCoveredRecord',
  tableName: 'fixture_partial_covered',
  properties: {
    id: { type: 'uuid', primary: true },
    tenantId: { type: 'uuid', fieldName: 'tenant_id' },
  },
})

const FixturePartialUncoveredSchema = new EntitySchema<FixturePartialUncoveredRecord>({
  name: 'FixturePartialUncoveredRecord',
  tableName: 'fixture_partial_uncovered',
  properties: {
    id: { type: 'uuid', primary: true },
    tenantId: { type: 'uuid', fieldName: 'tenant_id' },
  },
})

const authModuleDecl: Module = {
  id: 'auth',
  privacy: {
    dataClasses: [
      {
        id: 'auth.users',
        subjectKinds: ['auth:user'],
        tables: ['users'],
        handler: 'authPrivacyHandler',
        eraseMode: 'delete',
        erasePhase: 'root',
        eraseOrder: 100,
        supportedEraseModes: ['anonymize', 'hard_delete'],
        capabilities: ['export', 'erase'],
        identifierKinds: ['email', 'user_id'],
      },
    ],
  },
}

const dataExitModuleDecl: Module = {
  id: 'data_exit',
  privacy: dataExitPrivacy,
}

const fixturePartialModuleDecl: Module = {
  id: 'fixture_partial_app',
  privacy: {
    dataClasses: [
      {
        id: 'fixture_partial_app.covered',
        subjectKinds: ['auth:user'],
        tables: ['fixture_partial_covered'],
        handler: 'fixturePartialHandler',
        eraseMode: 'delete',
        erasePhase: 'dependant',
        eraseOrder: 80,
        supportedEraseModes: ['anonymize', 'hard_delete'],
        capabilities: ['export', 'erase'],
      },
    ],
  },
}

describeWithPostgres('TC-PRIVACY-014 runtime unknown-coverage fail-closed (PostgreSQL + MikroORM)', () => {
  let postgres: StartedTestContainer | undefined
  let cleanOrm: MikroORM
  let uncoveredOrm: MikroORM
  let partialOrm: MikroORM
  let previousModules: Module[]
  let previousEntityIds: ReturnType<typeof getEntityIds>

  beforeAll(async () => {
    previousModules = (() => {
      try {
        return getModules()
      } catch {
        return []
      }
    })()
    previousEntityIds = getEntityIds(false)

    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({
        POSTGRES_DB: 'data_exit_coverage_test',
        POSTGRES_USER: 'data_exit_coverage_test',
        POSTGRES_PASSWORD: 'data_exit_coverage_test',
      })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
      .start()

    const connection = {
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'data_exit_coverage_test',
      user: 'data_exit_coverage_test',
      password: 'data_exit_coverage_test',
    }

    uncoveredOrm = await MikroORM.init({
      ...connection,
      entities: [User, DataExitRun, DataExitRunItem, DataExitPart, DataExitPartFile, FixtureUncoveredRecordSchema],
    })
    await uncoveredOrm.schema.create()
    await uncoveredOrm.em.execute(
      `create table if not exists encryption_maps (
        id uuid primary key,
        entity_id text not null,
        tenant_id uuid,
        organization_id uuid,
        fields_json jsonb not null default '[]'::jsonb,
        is_active boolean not null default true,
        created_at timestamptz not null default now(),
        deleted_at timestamptz
      )`,
    )

    cleanOrm = await MikroORM.init({
      ...connection,
      entities: [User, DataExitRun, DataExitRunItem, DataExitPart, DataExitPartFile],
    })

    partialOrm = await MikroORM.init({
      ...connection,
      entities: [
        User,
        DataExitRun,
        DataExitRunItem,
        DataExitPart,
        DataExitPartFile,
        FixturePartialCoveredSchema,
        FixturePartialUncoveredSchema,
      ],
    })
  }, 120_000)

  afterAll(async () => {
    if (previousModules.length > 0) registerModules(previousModules)
    if (Object.keys(previousEntityIds).length > 0) registerEntityIds(previousEntityIds)
    await partialOrm?.close(true)
    await cleanOrm?.close(true)
    await uncoveredOrm?.close(true)
    await postgres?.stop()
  })

  function registerRuntimeState(modules: Module[]) {
    registerModules(modules)
    registerEntityIds({
      auth: { user: 'auth:user' },
      data_exit: {
        data_exit_run: 'data_exit:data_exit_run',
        data_exit_run_item: 'data_exit:data_exit_run_item',
        data_exit_part: 'data_exit:data_exit_part',
        data_exit_part_file: 'data_exit:data_exit_part_file',
      },
      fixture_uncovered_app: {
        fixture_uncovered_record: 'fixture_uncovered_app:fixture_uncovered_record',
      },
      fixture_partial_app: {
        fixture_partial_covered_record: 'fixture_partial_app:fixture_partial_covered_record',
        fixture_partial_uncovered_record: 'fixture_partial_app:fixture_partial_uncovered_record',
      },
    })
  }

  it('reports uncovered fixture app module in export and preview, blocks all destructive paths, rejects forged/stale tokens, and enforces resume safety', async () => {
    const tenantId = randomUUID()
    const organizationId = randomUUID()
    const actorUserId = randomUUID()
    const approverUserId = randomUUID()
    const subjectEmail = `tc-privacy-014.${randomUUID().slice(0, 8)}@example.test`
    const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), 'om-tc-privacy-014-pg-'))

    const em = uncoveredOrm.em.fork()
    const subjectUser = em.create(User, {
      tenantId,
      organizationId,
      email: subjectEmail,
      name: 'Uncovered Fixture Subject',
      isConfirmed: true,
      createdAt: new Date(),
    })
    const fixtureRow = em.create(FixtureUncoveredRecordSchema, {
      id: randomUUID(),
      tenantId,
      organizationId,
      subjectEmail,
    })
    await em.persist([subjectUser, fixtureRow]).flush()

    let twoPersonApproval = false
    const authEraseSpy = jest.fn(async (_req: unknown, opts: { dryRun: boolean; mode?: string }) => ({
      deleted: opts.mode === 'hard_delete' ? 1 : 0,
      anonymized: opts.mode === 'anonymize' ? 1 : 0,
      retained: [],
      touched: [{ entityType: 'auth:user', recordId: subjectUser.id, organizationId }],
      deletedRefs: opts.mode === 'hard_delete' ? [{ entityType: 'auth:user', recordId: subjectUser.id, organizationId }] : [],
      anonymizedRefs: opts.mode === 'anonymize' ? [{ entityType: 'auth:user', recordId: subjectUser.id, organizationId }] : [],
      filesToDelete: [],
    }))
    const authLockSpy = jest.fn(async () => ({ locked: true }))

    const makeContainer = (activeEm: typeof em) => {
      const container = createContainer()
      container.register({
        em: asValue(activeEm),
        rbacService: asValue({
          loadAcl: async () => ({ isSuperAdmin: true, features: ['*'], organizations: null }),
        }),
        moduleConfigService: asValue({ getRecord: async () => ({ value: twoPersonApproval }) }),
        authPrivacyHandler: asValue({
          findSubjects: async () => [{ kind: 'auth:user', id: subjectUser.id }],
          countSubject: async () => ({ sections: [{ key: 'users', records: 1 }], files: 0 }),
          exportSubject: async () => ({
            sections: [{ key: 'users', records: [{ id: subjectUser.id, email: subjectEmail }] }],
          }),
          lockSubject: authLockSpy,
          eraseSubject: authEraseSpy,
        }),
        dataExitPrivacyHandler: asValue({
          exportSubject: async () => ({ sections: [] }),
          eraseSubject: async () => ({ deleted: 0, anonymized: 0, retained: [], touched: [], filesToDelete: [] }),
        }),
        fixturePartialHandler: asValue({
          exportSubject: async () => ({ sections: [] }),
          eraseSubject: async () => ({ deleted: 0, anonymized: 0, retained: [], touched: [], filesToDelete: [] }),
        }),
      })
      return container
    }

    const secret = 'tc-privacy-014-pg-secret'
    const operator = { actorUserId, tenantId, organizationId, via: 'api' as const }
    const approver = { actorUserId: approverUserId, tenantId, organizationId, via: 'api' as const }
    const subjectRef = { kind: 'auth:user', id: subjectUser.id }

    const cleanContainer = makeContainer(cleanOrm.em.fork())
    const uncoveredContainer = makeContainer(uncoveredOrm.em.fork())
    const partialContainer = makeContainer(partialOrm.em.fork())

    try {
      // 1. Obtain a clean preview, a clean batch preview, and a clean pending-approval run BEFORE enabling the uncovered fixture app module
      registerRuntimeState([authModuleDecl, dataExitModuleDecl])
      const cleanService = createDataExitSubjectErasureService({
        container: cleanContainer,
        em: cleanOrm.em.fork(),
        enqueue: async () => undefined,
        secret,
      })

      const cleanPreview = await cleanService.previewErasure(operator, {
        mode: 'hard_delete',
        hardDeletePolicy: 'strict',
        target: { subjects: [subjectRef] },
      })
      expect(cleanPreview.canApply).toBe(true)
      expect(cleanPreview.notCovered).toEqual([])
      expect(cleanPreview.blockers).toEqual([])

      const cleanBatchPreview = await cleanService.previewBatchErasure(operator, {
        mode: 'anonymize',
        subjects: [subjectRef],
      })
      expect(cleanBatchPreview.eligibleCount).toBe(1)

      // Queue a pending-approval run while coverage is still clean
      twoPersonApproval = true
      const pendingSubmitted = await cleanService.submitErasure(operator, {
        mode: 'hard_delete',
        hardDeletePolicy: 'strict',
        target: { subjects: [subjectRef] },
        planHash: cleanPreview.planHash,
        confirmationText: cleanPreview.confirmationPhrase,
      })
      expect(pendingSubmitted.status).toBe('pending_approval')

      const cleanApproverPreview = await cleanService.approvalPreview(
        approver,
        await cleanOrm.em.fork().findOneOrFail(DataExitRun, { id: pendingSubmitted.runId }),
      )
      expect(cleanApproverPreview.canApply).toBe(true)

      // Queue a direct run for worker TOCTOU test using a second subject id
      twoPersonApproval = false
      const toctouSubject = { kind: 'auth:user', id: randomUUID() }
      const toctouPreview = await cleanService.previewErasure(operator, {
        mode: 'hard_delete',
        hardDeletePolicy: 'strict',
        target: { subjects: [toctouSubject] },
      })
      const queuedForToctou = await cleanService.submitErasure(operator, {
        mode: 'hard_delete',
        hardDeletePolicy: 'strict',
        target: { subjects: [toctouSubject] },
        planHash: toctouPreview.planHash,
        confirmationText: toctouPreview.confirmationPhrase,
      })
      expect(queuedForToctou.status).toBe('queued')

      // 2. Enable fixture_uncovered_app (has active ORM entity fixture_uncovered_records and NO privacy.ts)
      registerRuntimeState([authModuleDecl, dataExitModuleDecl, { id: 'fixture_uncovered_app' }])

      const uncoveredRegistry = buildSubjectPrivacyRegistry(undefined, undefined, {
        orm: uncoveredOrm.em.fork(),
        container: uncoveredContainer,
        requireOrmMetadata: true,
      })
      expect(uncoveredRegistry.ormMetadataChecked).toBe(true)
      expect(uncoveredRegistry.coverageStatus).toBe('incomplete')
      expect(uncoveredRegistry.notCovered).toEqual([
        {
          moduleId: 'fixture_uncovered_app',
          reason: 'no_privacy_declaration',
          tables: ['fixture_uncovered_records'],
        },
      ])

      // 2a. Subject export estimate & export archive report list fixture_uncovered_app under notCovered
      const estimate = await estimateSubjects(
        { container: uncoveredContainer, registry: uncoveredRegistry },
        { scope: { tenantId, organizationId }, subjects: [subjectRef] },
      )
      expect(estimate.notCovered).toEqual(uncoveredRegistry.notCovered)

      const sealedParts: string[] = []
      const exportResult = await executeSubjectExport(
        {
          runId: randomUUID(),
          scope: { tenantId, organizationId },
          subjectRequest: { subjects: [subjectRef] },
          includeFiles: false,
          partSizeBytes: 10 * 1024 * 1024,
          workspaceDir,
          registry: uncoveredRegistry,
        },
        {
          resolveHandler: (dc) => uncoveredContainer.resolve(dc.handler),
          onSeal: async (part) => {
            const copy = path.join(workspaceDir, `export-${part.seq}.zip`)
            await fs.copyFile(part.filePath, copy)
            sealedParts.push(copy)
          },
        },
      )
      expect(exportResult.status).toBe('completed')
      const zipEntries = new Map(readZip(sealedParts[0]).map((entry) => [entry.name, entry.data]))
      const subjectDoc = JSON.parse(zipEntries.get('subject.json')!.toString('utf8')) as SubjectExportDocument
      expect(subjectDoc.notCovered).toEqual([
        {
          moduleId: 'fixture_uncovered_app',
          reason: 'no_privacy_declaration',
          tables: ['fixture_uncovered_records'],
        },
      ])

      // 2b. Erasure preview blocks ALL destructive modes (anonymize, hard_delete strict, hard_delete fallback_anonymize)
      const uncoveredService = createDataExitSubjectErasureService({
        container: uncoveredContainer,
        em: uncoveredOrm.em.fork(),
        enqueue: async () => undefined,
        secret,
      })

      const runsBeforeBlocked = await uncoveredOrm.em.fork().count(DataExitRun, { tenantId })

      for (const [mode, hardDeletePolicy] of [
        ['anonymize', 'strict'],
        ['hard_delete', 'strict'],
        ['hard_delete', 'fallback_anonymize'],
      ] as const) {
        const preview = await uncoveredService.previewErasure(operator, {
          mode,
          hardDeletePolicy,
          target: { subjects: [subjectRef] },
        })
        expect(preview.canApply).toBe(false)
        expect(preview.notCovered).toEqual(uncoveredRegistry.notCovered)
        expect(preview.blockers).toEqual([
          expect.objectContaining({
            moduleId: 'fixture_uncovered_app',
            table: 'fixture_uncovered_records',
            reason: 'coverage_unknown',
            canFallbackAnonymize: false,
          }),
        ])

        await expect(
          uncoveredService.submitErasure(operator, {
            mode,
            hardDeletePolicy,
            target: { subjects: [subjectRef] },
            planHash: preview.planHash,
            confirmationText: preview.confirmationPhrase,
          }),
        ).rejects.toBeInstanceOf(ErasureBlockedError)
      }

      // 2c. Forged and stale clean preview tokens are rejected with plan_stale
      await expect(
        uncoveredService.submitErasure(operator, {
          mode: 'hard_delete',
          hardDeletePolicy: 'strict',
          target: { subjects: [subjectRef] },
          planHash: cleanPreview.planHash,
          confirmationText: cleanPreview.confirmationPhrase,
        }),
      ).rejects.toMatchObject({ code: 'plan_stale' })

      await expect(
        uncoveredService.submitErasure(operator, {
          mode: 'hard_delete',
          hardDeletePolicy: 'strict',
          target: { subjects: [subjectRef] },
          planHash: `${cleanPreview.planHash}tampered`,
          confirmationText: cleanPreview.confirmationPhrase,
        }),
      ).rejects.toMatchObject({ code: 'plan_stale' })

      // 2d. Batch preview & submit fail closed (stale clean batch -> plan_stale, blocked batch -> ErasureBlockedError)
      const uncoveredBatchPreview = await uncoveredService.previewBatchErasure(operator, {
        mode: 'anonymize',
        subjects: [subjectRef],
      })
      expect(uncoveredBatchPreview.eligibleCount).toBe(0)
      expect(uncoveredBatchPreview.notCovered).toEqual(uncoveredRegistry.notCovered)

      await expect(
        uncoveredService.submitBatchErasure(operator, {
          mode: 'anonymize',
          subjects: [subjectRef],
          planHash: cleanBatchPreview.planHash,
          confirmationText: cleanBatchPreview.confirmationPhrase,
        }),
      ).rejects.toMatchObject({ code: 'plan_stale' })

      await expect(
        uncoveredService.submitBatchErasure(operator, {
          mode: 'anonymize',
          subjects: [subjectRef],
          planHash: uncoveredBatchPreview.planHash,
          confirmationText: uncoveredBatchPreview.confirmationPhrase,
        }),
      ).rejects.toBeInstanceOf(ErasureBlockedError)

      // 2e. Two-person approval fails closed once coverage becomes unknown
      const pendingRun = await uncoveredOrm.em.fork().findOneOrFail(DataExitRun, { id: pendingSubmitted.runId })
      const uncoveredApprovalPreview = await uncoveredService.approvalPreview(approver, pendingRun)
      expect(uncoveredApprovalPreview.canApply).toBe(false)
      expect(uncoveredApprovalPreview.blockers[0]).toMatchObject({
        moduleId: 'fixture_uncovered_app',
        reason: 'coverage_unknown',
      })

      await expect(
        uncoveredService.approveErasure(approver, pendingRun, {
          freshPlanHash: cleanApproverPreview.planHash,
          confirmationText: cleanApproverPreview.confirmationPhrase,
        }),
      ).rejects.toMatchObject({ code: 'plan_stale' })

      await expect(
        uncoveredService.approveErasure(approver, pendingRun, {
          freshPlanHash: uncoveredApprovalPreview.planHash,
          confirmationText: uncoveredApprovalPreview.confirmationPhrase,
        }),
      ).rejects.toBeInstanceOf(ErasureBlockedError)

      expect((await uncoveredOrm.em.fork().findOneOrFail(DataExitRun, { id: pendingRun.id })).status).toBe(
        'pending_approval',
      )

      // Zero new runs were created by any blocked/forged/stale attempt
      expect(await uncoveredOrm.em.fork().count(DataExitRun, { tenantId })).toBe(runsBeforeBlocked)

      // 2f. Real worker execution refuses queued TOCTOU run with coverage_unknown before any lock or write
      authLockSpy.mockClear()
      authEraseSpy.mockClear()
      const workerOutcome = await processDataExitRun(queuedForToctou.runId, {
        ports: createDbRunPorts(uncoveredContainer, resolveDataExitConfig()),
        config: resolveDataExitConfig(),
      })
      expect(workerOutcome).toEqual({ outcome: 'refused' })
      const refusedRun = await uncoveredOrm.em.fork().findOneOrFail(DataExitRun, { id: queuedForToctou.runId })
      expect(refusedRun.status).toBe('refused')
      expect(refusedRun.errorCode).toBe('coverage_unknown')
      expect(refusedRun.erasureReport).toBeNull()
      expect(authLockSpy).not.toHaveBeenCalled()
      expect(authEraseSpy.mock.calls.every(([, opts]) => opts.dryRun === true)).toBe(true)

      // 2g. Resume/retry safety: incomplete run cannot be retried via service and cannot perform new domain writes or complete on resume
      const incompleteRun = uncoveredOrm.em.fork().create(DataExitRun, {
        tenantId,
        organizationId,
        kind: 'subject_delete',
        erasurePolicy: 'strict',
        mode: 'plain',
        includeFiles: false,
        archiveEncrypted: false,
        partSizeBytes: '0',
        status: 'incomplete',
        subjectRequest: { subjects: [subjectRef] },
        subjectKeys: [`subject:auth:user:${subjectUser.id}`],
        erasureCheckpoint: {
          version: 1,
          via: 'api',
          effectsStarted: true,
          domainEffectsCommitted: true,
          lockedSubjects: [subjectRef],
          escalatedSubjects: [],
          touchedRefs: [{ entityType: 'auth:user', recordId: subjectUser.id, organizationId }],
          deletedRefs: [{ entityType: 'auth:user', recordId: subjectUser.id, organizationId }],
          anonymizedRefs: [],
          filesToDelete: [],
          receiptWatermark: 1,
          cleanupWatermark: 1,
        },
        totals: { records: 0, files: 0, bytes: 0, parts: 0 },
        resumable: false,
        attempt: 1,
        cancelRequested: false,
      })
      const saveEm = uncoveredOrm.em.fork()
      await saveEm.persist(incompleteRun).flush()

      await expect(uncoveredService.retryErasure(operator, incompleteRun)).rejects.toBeInstanceOf(
        ErasureBlockedError,
      )
      expect((await uncoveredOrm.em.fork().findOneOrFail(DataExitRun, { id: incompleteRun.id })).status).toBe(
        'incomplete',
      )

      authLockSpy.mockClear()
      authEraseSpy.mockClear()
      const resumedOutcome = await executeSubjectErasure(
        {
          run: incompleteRun,
          subjectRequest: incompleteRun.subjectRequest ?? null,
          registry: uncoveredRegistry,
          existingCheckpoint: incompleteRun.erasureCheckpoint ?? null,
        },
        { container: uncoveredContainer },
      )
      expect(resumedOutcome.status).toBe('incomplete')
      expect(resumedOutcome.errorCode).toBe('coverage_unknown')
      expect(resumedOutcome.report).toBeNull()
      expect(authLockSpy).not.toHaveBeenCalled()
      expect(authEraseSpy).not.toHaveBeenCalled()

      // Subject user and fixture app record remain completely untouched in PostgreSQL
      expect(await uncoveredOrm.em.fork().count(User, { id: subjectUser.id })).toBe(1)
      expect(await uncoveredOrm.em.fork().count(FixtureUncoveredRecordSchema, { id: fixtureRow.id })).toBe(1)

      // 3. Partial-coverage fixture module (HAS privacy.ts for table A, omits active ORM table B) is also caught and blocked
      registerRuntimeState([authModuleDecl, dataExitModuleDecl, fixturePartialModuleDecl])
      const partialRegistry = buildSubjectPrivacyRegistry(undefined, undefined, {
        orm: partialOrm.em.fork(),
        container: partialContainer,
        requireOrmMetadata: true,
      })
      expect(partialRegistry.coverageStatus).toBe('incomplete')
      expect(partialRegistry.notCovered).toEqual([
        {
          moduleId: 'fixture_partial_app',
          reason: 'uncovered_table',
          tables: ['fixture_partial_uncovered'],
        },
      ])
      const partialService = createDataExitSubjectErasureService({
        container: partialContainer,
        em: partialOrm.em.fork(),
        enqueue: async () => undefined,
        secret,
      })
      const partialPreview = await partialService.previewErasure(operator, {
        mode: 'anonymize',
        target: { subjects: [subjectRef] },
      })
      expect(partialPreview.canApply).toBe(false)
      expect(partialPreview.blockers).toEqual([
        expect.objectContaining({
          moduleId: 'fixture_partial_app',
          table: 'fixture_partial_uncovered',
          reason: 'coverage_unknown',
          canFallbackAnonymize: false,
        }),
      ])
    } finally {
      await fs.rm(workspaceDir, { recursive: true, force: true })
      await cleanContainer.dispose()
      await uncoveredContainer.dispose()
      await partialContainer.dispose()
      void DataExitError
    }
  }, 60_000)
})
