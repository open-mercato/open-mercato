import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { apiRequestWithSelectedOrg } from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'
import { createExportOrganization, getRunDetail, removeFixtures } from './helpers/dataExit'

export const integrationMeta = {
  dependsOnModules: ['data_exit', 'customers', 'sales'],
}

test('TC-PRIVACY-014: commercial order blocks strict hard delete with legal_retention and falls back to allowlisted anonymization', async ({
  request,
}) => {
  expect(process.env.DATABASE_URL?.trim()).toBeTruthy()
  const token = await getAuthToken(request, 'superadmin')
  const cleanup: Array<() => Promise<unknown>> = []

  try {
    const org = await createExportOrganization(request, token)
    cleanup.unshift(org.remove)

    const suffix = randomUUID().replaceAll('-', '').slice(0, 10)
    const email = `privacy.014.${suffix}@example.com`

    const personRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/customers/people', {
      token,
      selectedOrgId: org.id,
      data: { firstName: 'Buyer', lastName: 'Retained', displayName: `Buyer Retained ${suffix}`, primaryEmail: email },
    })
    expect(personRes.status()).toBe(201)
    const personId = (await readJsonSafe<{ id?: string }>(personRes))?.id ?? ''
    expect(personId).toBeTruthy()

    const orderId = randomUUID()
    const invoiceId = randomUUID()
    await withClient(async (c) => {
      await c.query(
        `insert into sales_orders (id, organization_id, tenant_id, order_number, currency_code, customer_entity_id, customer_snapshot, comments, created_at, updated_at)
         values ($1, $2, $3, $4, 'EUR', $5, $6::jsonb, 'Private buyer note', now(), now())`,
        [
          orderId,
          org.id,
          org.tenantId,
          `ORD-PRIV14-${suffix}`,
          personId,
          JSON.stringify({
            customer: { id: personId, kind: 'person', displayName: `Buyer Retained ${suffix}`, primaryEmail: email, primaryPhone: '+48123123123' },
            contact: { firstName: 'Buyer', lastName: 'Retained' },
          }),
        ],
      )
      await c.query(
        `insert into sales_invoices (id, organization_id, tenant_id, order_id, invoice_number, currency_code, created_at, updated_at)
         values ($1, $2, $3, $4, $5, 'EUR', now(), now())`,
        [invoiceId, org.id, org.tenantId, orderId, `INV-PRIV14-${suffix}`],
      )
    })
    cleanup.unshift(() =>
      withClient(async (c) => {
        await c.query('delete from sales_invoices where id = $1', [invoiceId])
        await c.query('delete from sales_orders where id = $1', [orderId])
      }),
    )

<<<<<<< HEAD
    // 1. Strict hard delete preview MUST refuse with legal_retention blocker
    const strictPreviewRes = await apiRequest(request, 'POST', '/api/data_exit/subjects/erasure/preview', {
      token,
      data: {
        organizationId: org.id,
=======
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
>>>>>>> c33f79f07e (fix(data_exit): enforce superadmin and user target guards in subject erasure (#13877) (#14408))
        mode: 'hard_delete',
        hardDeletePolicy: 'strict',
        target: { subjects: [{ kind: 'customers:person', id: personId }] },
      },
    })
    expect(strictPreviewRes.status()).toBe(200)
    const strictPreview = await readJsonSafe<{
      canApply: boolean
      blockers: Array<{ table: string; reason: string; canFallbackAnonymize: boolean }>
    }>(strictPreviewRes)
    expect(strictPreview?.canApply).toBe(false)
    expect(strictPreview?.blockers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ table: 'sales_orders', reason: 'legal_retention', canFallbackAnonymize: true }),
      ]),
    )

    // 2. Fallback anonymize preview succeeds and strips non-allowlisted PII from the commercial order
    const fallbackPreviewRes = await apiRequest(request, 'POST', '/api/data_exit/subjects/erasure/preview', {
      token,
      data: {
        organizationId: org.id,
        mode: 'hard_delete',
        hardDeletePolicy: 'fallback_anonymize',
        target: { subjects: [{ kind: 'customers:person', id: personId }] },
      },
    })
    expect(fallbackPreviewRes.status()).toBe(200)
    const fallbackPreview = await readJsonSafe<{
      canApply: boolean
      planHash: string
      confirmationPhrase: string
    }>(fallbackPreviewRes)
    expect(fallbackPreview?.canApply).toBe(true)

    const submitRes = await apiRequest(request, 'POST', '/api/data_exit/subjects/erasure', {
      token,
      data: {
        organizationId: org.id,
        mode: 'hard_delete',
        hardDeletePolicy: 'fallback_anonymize',
        target: { subjects: [{ kind: 'customers:person', id: personId }] },
        planHash: fallbackPreview!.planHash,
        confirmationText: fallbackPreview!.confirmationPhrase,
        reasonCode: 'dsr_art17_request',
      },
    })
    expect(submitRes.status()).toBe(202)
    const { runId } = (await readJsonSafe<{ runId: string }>(submitRes))!
    cleanup.unshift(() =>
      withClient(async (c) => {
        await c.query('delete from data_exit_run_items where run_id = $1', [runId])
        await c.query('delete from data_exit_runs where id = $1', [runId])
      }),
    )

    await drainIntegrationQueue('data-exit-run')
    expect((await getRunDetail(request, token, runId)).body?.run.status).toBe('completed')

    const orderReadbackRes = await apiRequestWithSelectedOrg(request, 'GET', `/api/sales/orders?id=${orderId}`, {
      token,
      selectedOrgId: org.id,
    })
    expect(orderReadbackRes.status()).toBe(200)
    const orderReadback = await readJsonSafe<{ items?: Array<{ customerSnapshot?: Record<string, unknown>; comments?: string | null }> }>(
      orderReadbackRes,
    )
    const readbackOrder = orderReadback?.items?.[0]
    expect(readbackOrder).toBeTruthy()
    expect(readbackOrder?.comments ?? null).toBeNull()
    const snapshotJson = JSON.stringify(readbackOrder?.customerSnapshot ?? {})
    expect(snapshotJson).not.toContain(email)
    expect(snapshotJson).not.toContain('+48123123123')
    expect(snapshotJson).toContain(`Buyer Retained ${suffix}`)

    await withClient(async (c) => {
      const personRow = await c.query<{ anonymized_at: Date | null }>(
        'select anonymized_at from customer_entities where id = $1',
        [personId],
      )
      expect(personRow.rows[0]?.anonymized_at).not.toBeNull()
    })
  } finally {
    await removeFixtures(cleanup)
  }
})
