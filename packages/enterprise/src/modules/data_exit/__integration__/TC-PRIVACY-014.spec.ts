import { randomUUID } from 'node:crypto'
import { copyFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EntitySchema } from '@mikro-orm/core'
import { MikroORM, PostgreSqlDriver } from '@mikro-orm/postgresql'
import { asValue, createContainer } from 'awilix'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { apiRequestWithSelectedOrg } from '@open-mercato/core/helpers/integration/authFixtures'
import { resolveIntegrationDatabaseUrl, withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { deleteGeneralEntityIfExists, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { DataExitPart, DataExitPartFile, DataExitRun, DataExitRunItem } from '@open-mercato/enterprise/modules/data_exit/data/entities'
import dataExitPrivacy from '@open-mercato/enterprise/modules/data_exit/privacy'
import { resolveDataExitConfig } from '@open-mercato/enterprise/modules/data_exit/lib/config'
import { createDbRunPorts } from '@open-mercato/enterprise/modules/data_exit/lib/runService'
import { processDataExitRun } from '@open-mercato/enterprise/modules/data_exit/lib/runWorker'
import { executeSubjectErasure } from '@open-mercato/enterprise/modules/data_exit/lib/subjectErasureExecutor'
import { createDataExitSubjectErasureService, ErasureBlockedError } from '@open-mercato/enterprise/modules/data_exit/lib/subjectErasureService'
import { estimateSubjects } from '@open-mercato/enterprise/modules/data_exit/lib/subjectEstimator'
import { executeSubjectExport, type SubjectExportDocument } from '@open-mercato/enterprise/modules/data_exit/lib/subjectExecutor'
import { buildSubjectPrivacyRegistry } from '@open-mercato/enterprise/modules/data_exit/lib/subjectRegistry'
import { getEntityIds, registerEntityIds } from '@open-mercato/shared/lib/encryption/entityIds'
import { getModules, registerModules } from '@open-mercato/shared/lib/modules/registry'
import type { Module } from '@open-mercato/shared/modules/registry'
import { readZip } from '../__tests__/helpers/zip-reader'
import { createExportOrganization, removeFixtures } from './helpers/dataExit'

export const integrationMeta = {
  dependsOnModules: ['data_exit', 'customers', 'auth'],
}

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

test('TC-PRIVACY-014: uncovered fixture app module is reported under notCovered in export and erasure preview and blocks all destructive apply paths', async ({
  request,
}) => {
  const databaseUrl = resolveIntegrationDatabaseUrl()
  expect(databaseUrl).toBeTruthy()
  const token = await getAuthToken(request, 'superadmin')
  const cleanup: Array<() => Promise<unknown>> = []

  const previousModules = (() => {
    try {
      return getModules()
    } catch {
      return []
    }
  })()
  const previousEntityIds = getEntityIds(false)
  const fixtureSchema = `tc_privacy_014_${randomUUID().replaceAll('-', '').slice(0, 12)}`
  const workspaceDir = await mkdtemp(join(tmpdir(), 'om-tc-privacy-014-'))
  cleanup.unshift(() => rm(workspaceDir, { recursive: true, force: true }))

  let cleanOrm: MikroORM | undefined
  let uncoveredOrm: MikroORM | undefined
  let partialOrm: MikroORM | undefined

  try {
    // 1. Verify live API clean baseline: known coverage returns notCovered: [] and rejects forged preview tokens
    const org = await createExportOrganization(request, token)
    cleanup.unshift(org.remove)

    const suffix = randomUUID().replaceAll('-', '').slice(0, 10)
    const liveEmail = `privacy.014.${suffix}@example.com`
    const personRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/customers/people', {
      token,
      selectedOrgId: org.id,
      data: { firstName: 'Coverage', lastName: 'Check', displayName: `Coverage Check ${suffix}`, primaryEmail: liveEmail },
    })
    expect(personRes.status()).toBe(201)
    const personId = (await readJsonSafe<{ id?: string }>(personRes))?.id ?? ''
    expect(personId).toBeTruthy()
    cleanup.unshift(() => deleteGeneralEntityIfExists(request, token, '/api/customers/people', personId))

    const livePreviewRes = await apiRequest(request, 'POST', '/api/data_exit/subjects/erasure/preview', {
      token,
      data: {
        organizationId: org.id,
        mode: 'hard_delete',
        hardDeletePolicy: 'strict',
        target: { subjects: [{ kind: 'customers:person', id: personId }] },
      },
    })
    expect(livePreviewRes.status()).toBe(200)
    const livePreview = await readJsonSafe<{
      canApply: boolean
      planHash: string
      confirmationPhrase: string
      notCovered: Array<{ moduleId: string; reason: string; tables?: string[] }>
      blockers: Array<{ reason: string }>
    }>(livePreviewRes)
    expect(livePreview?.canApply).toBe(true)
    expect(livePreview?.notCovered).toEqual([])
    expect(livePreview?.blockers).toEqual([])

    const forgedSubmitRes = await apiRequest(request, 'POST', '/api/data_exit/subjects/erasure', {
      token,
      data: {
        organizationId: org.id,
        mode: 'hard_delete',
        hardDeletePolicy: 'strict',
        target: { subjects: [{ kind: 'customers:person', id: personId }] },
        planHash: `${livePreview!.planHash}forged`,
        confirmationText: livePreview!.confirmationPhrase,
        reasonCode: 'dsr_art17_request',
      },
    })
    expect(forgedSubmitRes.status()).toBe(409)
    expect((await readJsonSafe<{ errorCode?: string }>(forgedSubmitRes))?.errorCode).toBe('data_exit.erasure.plan_stale')

    // 2. Real PostgreSQL + MikroORM runtime with a fixture app module owning an entity and lacking privacy.ts
    await withClient(async (c) => {
      await c.query(`create schema "${fixtureSchema}"`)
    })
    cleanup.unshift(() =>
      withClient(async (c) => {
        await c.query(`drop schema if exists "${fixtureSchema}" cascade`)
      }),
    )

    const fixtureOrmOptions = {
      driver: PostgreSqlDriver,
      clientUrl: databaseUrl,
      schema: fixtureSchema,
      driverOptions: { options: `-c search_path=${fixtureSchema},pg_catalog` },
    }

    uncoveredOrm = await MikroORM.init({
      ...fixtureOrmOptions,
      entities: [User, DataExitRun, DataExitRunItem, DataExitPart, DataExitPartFile, FixtureUncoveredRecordSchema],
    })
    await uncoveredOrm.schema.create({ schema: fixtureSchema })
    await uncoveredOrm.em.execute(
      `create table if not exists "${fixtureSchema}".encryption_maps (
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
      ...fixtureOrmOptions,
      entities: [User, DataExitRun, DataExitRunItem, DataExitPart, DataExitPartFile],
    })

    partialOrm = await MikroORM.init({
      ...fixtureOrmOptions,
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

    const registerFixtureRuntime = (modules: Module[]) => {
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

    const tenantId = randomUUID()
    const organizationId = randomUUID()
    const actorUserId = randomUUID()
    const approverUserId = randomUUID()
    const subjectEmail = `fixture.uncovered.${suffix}@example.test`

    const seedEm = uncoveredOrm.em.fork()
    const subjectUser = seedEm.create(User, {
      tenantId,
      organizationId,
      email: subjectEmail,
      name: 'Fixture Subject',
      isConfirmed: true,
      createdAt: new Date(),
    })
    const uncoveredRecord = seedEm.create(FixtureUncoveredRecordSchema, {
      id: randomUUID(),
      tenantId,
      organizationId,
      subjectEmail,
    })
    await seedEm.persist([subjectUser, uncoveredRecord]).flush()

    let twoPersonApproval = false
    const authLockCalls: unknown[] = []
    const authWriteCalls: unknown[] = []
    const makeContainer = (activeEm: typeof seedEm) => {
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
          lockSubject: async (req: unknown) => {
            authLockCalls.push(req)
            return { locked: true }
          },
          eraseSubject: async (_req: unknown, opts: { dryRun: boolean; mode?: string }) => {
            if (!opts.dryRun) authWriteCalls.push(opts)
            return {
              deleted: opts.mode === 'hard_delete' ? 1 : 0,
              anonymized: opts.mode === 'anonymize' ? 1 : 0,
              retained: [],
              touched: [{ entityType: 'auth:user', recordId: subjectUser.id, organizationId }],
              filesToDelete: [],
            }
          },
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

    const secret = 'tc-privacy-014-integration-secret'
    const operator = { actorUserId, tenantId, organizationId, via: 'api' as const }
    const approver = { actorUserId: approverUserId, tenantId, organizationId, via: 'api' as const }
    const subjectRef = { kind: 'auth:user', id: subjectUser.id }

    const cleanContainer = makeContainer(cleanOrm.em.fork())
    const uncoveredContainer = makeContainer(uncoveredOrm.em.fork())
    const partialContainer = makeContainer(partialOrm.em.fork())
    cleanup.unshift(async () => {
      await partialContainer.dispose()
      await uncoveredContainer.dispose()
      await cleanContainer.dispose()
    })

    // 2a. Capture a clean preview and a queued run BEFORE enabling fixture_uncovered_app
    registerFixtureRuntime([authModuleDecl, dataExitModuleDecl])
    const cleanService = createDataExitSubjectErasureService({
      container: cleanContainer,
      em: cleanOrm.em.fork(),
      enqueue: async () => undefined,
      secret,
    })
    const staleCleanPreview = await cleanService.previewErasure(operator, {
      mode: 'hard_delete',
      hardDeletePolicy: 'strict',
      target: { subjects: [subjectRef] },
    })
    expect(staleCleanPreview.canApply).toBe(true)
    expect(staleCleanPreview.notCovered).toEqual([])

    const cleanBatchPreview = await cleanService.previewBatchErasure(operator, {
      mode: 'anonymize',
      subjects: [subjectRef],
    })
    expect(cleanBatchPreview.eligibleCount).toBe(1)

    twoPersonApproval = true
    const pendingSubmitted = await cleanService.submitErasure(operator, {
      mode: 'hard_delete',
      hardDeletePolicy: 'strict',
      target: { subjects: [subjectRef] },
      planHash: staleCleanPreview.planHash,
      confirmationText: staleCleanPreview.confirmationPhrase,
    })
    expect(pendingSubmitted.status).toBe('pending_approval')

    const cleanApproverPreview = await cleanService.approvalPreview(
      approver,
      await cleanOrm.em.fork().findOneOrFail(DataExitRun, { id: pendingSubmitted.runId }),
    )
    expect(cleanApproverPreview.canApply).toBe(true)

    twoPersonApproval = false
    const toctouSubject = { kind: 'auth:user', id: randomUUID() }
    const toctouPreview = await cleanService.previewErasure(operator, {
      mode: 'hard_delete',
      hardDeletePolicy: 'strict',
      target: { subjects: [toctouSubject] },
    })
    const queuedRun = await cleanService.submitErasure(operator, {
      mode: 'hard_delete',
      hardDeletePolicy: 'strict',
      target: { subjects: [toctouSubject] },
      planHash: toctouPreview.planHash,
      confirmationText: toctouPreview.confirmationPhrase,
    })
    expect(queuedRun.status).toBe('queued')

    // 2b. Enable fixture_uncovered_app (entity fixture_uncovered_records, NO privacy.ts)
    registerFixtureRuntime([authModuleDecl, dataExitModuleDecl, { id: 'fixture_uncovered_app' }])

    const uncoveredRegistry = buildSubjectPrivacyRegistry(undefined, undefined, {
      orm: uncoveredOrm.em.fork(),
      container: uncoveredContainer,
      requireOrmMetadata: true,
    })
    expect(uncoveredRegistry.coverageStatus).toBe('incomplete')
    expect(uncoveredRegistry.ormMetadataChecked).toBe(true)
    expect(uncoveredRegistry.notCovered).toEqual([
      {
        moduleId: 'fixture_uncovered_app',
        reason: 'no_privacy_declaration',
        tables: ['fixture_uncovered_records'],
      },
    ])

    // 2c. Export estimate & export report (subject.json) list fixture_uncovered_app under notCovered by module ID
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
          const copy = join(workspaceDir, `export-${part.seq}.zip`)
          await copyFile(part.filePath, copy)
          sealedParts.push(copy)
        },
      },
    )
    expect(exportResult.status).toBe('completed')
    const archiveEntries = new Map(readZip(sealedParts[0]).map((entry) => [entry.name, entry.data]))
    const subjectReport = JSON.parse(archiveEntries.get('subject.json')!.toString('utf8')) as SubjectExportDocument
    expect(subjectReport.notCovered).toEqual([
      {
        moduleId: 'fixture_uncovered_app',
        reason: 'no_privacy_declaration',
        tables: ['fixture_uncovered_records'],
      },
    ])

    // 2d. Erasure preview lists fixture_uncovered_app under notCovered & blocks all destructive modes
    const uncoveredService = createDataExitSubjectErasureService({
      container: uncoveredContainer,
      em: uncoveredOrm.em.fork(),
      enqueue: async () => undefined,
      secret,
    })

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

    // 2e. Stale & forged preview tokens, batch apply, and two-person approval all fail closed
    const runsBeforeBlocked = await uncoveredOrm.em.fork().count(DataExitRun, { tenantId })

    await expect(
      uncoveredService.submitErasure(operator, {
        mode: 'hard_delete',
        hardDeletePolicy: 'strict',
        target: { subjects: [subjectRef] },
        planHash: staleCleanPreview.planHash,
        confirmationText: staleCleanPreview.confirmationPhrase,
      }),
    ).rejects.toMatchObject({ code: 'plan_stale' })

    await expect(
      uncoveredService.submitErasure(operator, {
        mode: 'hard_delete',
        hardDeletePolicy: 'strict',
        target: { subjects: [subjectRef] },
        planHash: `${staleCleanPreview.planHash}forged`,
        confirmationText: staleCleanPreview.confirmationPhrase,
      }),
    ).rejects.toMatchObject({ code: 'plan_stale' })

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

    expect((await uncoveredOrm.em.fork().findOneOrFail(DataExitRun, { id: pendingRun.id })).status).toBe('pending_approval')
    expect(await uncoveredOrm.em.fork().count(DataExitRun, { tenantId })).toBe(runsBeforeBlocked)

    // 2f. Real worker TOCTOU pre-flight refuses queued run before any lock or write
    const workerOutcome = await processDataExitRun(queuedRun.runId, {
      ports: createDbRunPorts(uncoveredContainer, resolveDataExitConfig()),
      config: resolveDataExitConfig(),
    })
    expect(workerOutcome).toEqual({ outcome: 'refused' })
    const refusedRun = await uncoveredOrm.em.fork().findOneOrFail(DataExitRun, { id: queuedRun.runId })
    expect(refusedRun.status).toBe('refused')
    expect(refusedRun.errorCode).toBe('coverage_unknown')
    expect(refusedRun.erasureReport).toBeNull()

    // 2g. Resumed incomplete run cannot retry or perform new domain writes while coverage is unknown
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

    await expect(uncoveredService.retryErasure(operator, incompleteRun)).rejects.toBeInstanceOf(ErasureBlockedError)

    const resumed = await executeSubjectErasure(
      {
        run: incompleteRun,
        subjectRequest: incompleteRun.subjectRequest ?? null,
        registry: uncoveredRegistry,
        existingCheckpoint: incompleteRun.erasureCheckpoint ?? null,
      },
      { container: uncoveredContainer },
    )
    expect(resumed.status).toBe('incomplete')
    expect(resumed.errorCode).toBe('coverage_unknown')
    expect(resumed.report).toBeNull()
    expect(authLockCalls).toEqual([])
    expect(authWriteCalls).toEqual([])
    expect(await uncoveredOrm.em.fork().count(User, { id: subjectUser.id })).toBe(1)
    expect(await uncoveredOrm.em.fork().count(FixtureUncoveredRecordSchema, { id: uncoveredRecord.id })).toBe(1)

    // 2h. Declared module missing an active ORM table is also caught as uncovered_table and blocks apply
    registerFixtureRuntime([authModuleDecl, dataExitModuleDecl, fixturePartialModuleDecl])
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
    expect(partialPreview.notCovered).toEqual(partialRegistry.notCovered)
    expect(partialPreview.blockers).toEqual([
      expect.objectContaining({
        moduleId: 'fixture_partial_app',
        table: 'fixture_partial_uncovered',
        reason: 'coverage_unknown',
        canFallbackAnonymize: false,
      }),
    ])
    await expect(
      partialService.submitErasure(operator, {
        mode: 'anonymize',
        target: { subjects: [subjectRef] },
        planHash: partialPreview.planHash,
        confirmationText: partialPreview.confirmationPhrase,
      }),
    ).rejects.toBeInstanceOf(ErasureBlockedError)
  } finally {
    if (previousModules.length > 0) registerModules(previousModules)
    if (Object.keys(previousEntityIds).length > 0) registerEntityIds(previousEntityIds)
    await partialOrm?.close(true)
    await cleanOrm?.close(true)
    await uncoveredOrm?.close(true)
    await removeFixtures(cleanup)
  }
})
