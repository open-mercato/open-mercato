import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import { apiRequestWithSelectedOrg } from '@open-mercato/core/helpers/integration/authFixtures'
import { portalCookieHeaders } from '@open-mercato/core/helpers/integration/customerAccountsFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { portalCall, uniqueClientIp } from '@open-mercato/core/helpers/integration/formsFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'
import { parseBooleanToken } from '@open-mercato/shared/lib/boolean'
import {
  cleanupRun,
  createRun,
  getRunDetail,
  readArchiveRows,
  readRunArchive,
  removeFixtures,
} from './helpers/dataExit'
import {
  getTargetIdentifiers,
  getTargetSubjects,
  NON_SEEDED_PRIVACY_CLASS_IDS,
  OPTIONAL_CLOSURE_MODULES,
  seedTandemPrivacyFixtures,
  type TandemFixtureBundle,
} from './tandemPrivacyFixtures'

export const integrationMeta = {
  dependsOnModules: [
    'data_exit',
    'privacy',
    'record_locks',
    'customers',
    'customer_accounts',
    'auth',
    'staff',
    'planner',
    'sales',
    'checkout',
    'cart',
    'forms',
    'messages',
    'communication_channels',
    'phone_calls',
    'workflows',
    'ai_assistant',
    'notifications',
    'warranty_claims',
    'inbox_ops',
    'example',
    'api_keys',
    'dashboards',
    'devices',
    'entities',
    'perspectives',
    'customer_groups',
    'documents',
    'promotions',
    'attachments',
    'audit_logs',
    'query_index',
    'search',
  ],
}

const SALES_CUSTOMER_ALLOWED_KEYS = new Set([
  'id',
  'kind',
  'displayName',
  'firstName',
  'lastName',
  'legalName',
  'personProfile',
  'companyProfile',
])

const SALES_ADDRESS_ALLOWED_KEYS = new Set([
  'name',
  'companyName',
  'addressLine1',
  'addressLine2',
  'line1',
  'line2',
  'buildingNumber',
  'flatNumber',
  'city',
  'region',
  'postalCode',
  'country',
])

const SALES_TAX_ALLOWED_KEYS = new Set([
  'vatId',
  'buyerVatId',
  'vatNumber',
  'taxId',
  'taxNumber',
  'taxRate',
  'taxAmount',
  'taxBreakdown',
  'breakdown',
  'rates',
  'summary',
  'reverseCharge',
  'taxExempt',
  'countryCode',
  'currencyCode',
])

function assertRecordContainsNoPii(
  label: string,
  payload: unknown,
  forbiddenTokens: readonly string[],
): void {
  const serialized = JSON.stringify(payload ?? null).toLowerCase()
  for (const token of forbiddenTokens) {
    expect(
      serialized,
      `${label} must not contain erased subject token "${token}"`,
    ).not.toContain(token.toLowerCase())
  }
}

test.describe.serial('TC-PRIVACY-013: tandem all-module GDPR export, erasure, legal-retention, and live readback closure', () => {
  let superToken = ''
  let fixtures: TandemFixtureBundle | null = null
  const sharedCleanup: Array<() => Promise<unknown>> = []
  let exportRunId = ''
  let erasureRunId = ''

  test.afterAll(async ({ request }) => {
    const extraCleanup: Array<() => Promise<unknown>> = []
    if (exportRunId) {
      extraCleanup.push(() => cleanupRun(request, superToken, exportRunId).catch(() => undefined))
    }
    if (erasureRunId) {
      extraCleanup.push(() =>
        withClient(async (c) => {
          await c.query('delete from data_exit_run_items where run_id = $1', [erasureRunId])
          await c.query('delete from data_exit_runs where id = $1', [erasureRunId])
        }),
      )
    }
    await removeFixtures([...extraCleanup, ...sharedCleanup])
    sharedCleanup.length = 0
    exportRunId = ''
    erasureRunId = ''
    fixtures = null
  })

  test('1. seeds all enabled subject-owning modules and confirms pre-erasure positive readbacks (list, detail, search, blobs, audit)', async ({
    request,
  }, testInfo) => {
    expect(process.env.DATABASE_URL?.trim(), 'DATABASE_URL must be provided by the integration runner').toBeTruthy()
    superToken = await getAuthToken(request, 'superadmin')
    fixtures = await seedTandemPrivacyFixtures(request, superToken, sharedCleanup)

    const requireAllOptional = parseBooleanToken(process.env.OM_PRIVACY_CLOSURE_REQUIRE_ALL_MODULES) === true
    if (requireAllOptional) {
      expect(
        fixtures.unavailableOptionalModules,
        `Strict closure mode requires all optional privacy modules (${OPTIONAL_CLOSURE_MODULES.join(', ')}) to be enabled`,
      ).toEqual([])
    }

    // Verify official-modules.json registry state and document external coverage status explicitly
    const { officialModulesRegistry, enabledModules, s3Emulator } = fixtures
    const enabledSet = new Set(enabledModules)
    for (const activatedOfficialModule of officialModulesRegistry.activated) {
      expect(
        enabledSet.has(activatedOfficialModule),
        `Activated official module "${activatedOfficialModule}" from official-modules.json must be loaded in GET /api/data_exit/options`,
      ).toBe(true)
    }
    if (!officialModulesRegistry.submoduleInstalled && officialModulesRegistry.activated.length === 0) {
      testInfo.annotations.push({
        type: 'official-modules-coverage',
        description:
          'official-modules.json declares available=[] / activated=[] and external/official-modules is not installed; external official-module GDPR coverage remains open outside this checkout.',
      })
    }

    const { org, target, control, ids } = fixtures

    // Positive pre-erasure readbacks: verify seeded target and control data are actually live before erasure
    expect(ids.formSubmissionId, 'Target Forms public intake submission must be seeded').toBeTruthy()
    expect(ids.formPortalSubmissionId, 'Target Forms portal submission must be seeded').toBeTruthy()
    expect(ids.controlFormSubmissionId, 'Control Forms public intake submission must be seeded').toBeTruthy()
    expect(ids.controlFormPortalSubmissionId, 'Control Forms portal submission must be seeded').toBeTruthy()

    const coreAndFormsReadbackPromise = (async () => {
      const [
        targetPersonRes,
        controlPersonRes,
        targetOrderRes,
        targetBlobRes,
        quoteBlobRes,
        controlBlobRes,
        preTargetPublicFormRes,
        preTargetPortalFormRes,
        preCtrlPublicFormRes,
        preCtrlPortalFormRes,
      ] = await Promise.all([
        apiRequestWithSelectedOrg(request, 'GET', `/api/customers/people?id=${encodeURIComponent(target.personId)}`, {
          token: superToken,
          selectedOrgId: org.id,
        }),
        apiRequestWithSelectedOrg(request, 'GET', `/api/customers/people?id=${encodeURIComponent(control.identity.personId)}`, {
          token: superToken,
          selectedOrgId: org.id,
        }),
        apiRequestWithSelectedOrg(request, 'GET', `/api/sales/orders?id=${encodeURIComponent(ids.commercialOrderId)}`, {
          token: superToken,
          selectedOrgId: org.id,
        }),
        apiRequestWithSelectedOrg(request, 'GET', `/api/attachments/file/${encodeURIComponent(target.personAttachmentId)}`, {
          token: superToken,
          selectedOrgId: org.id,
        }),
        apiRequestWithSelectedOrg(request, 'GET', `/api/attachments/file/${encodeURIComponent(ids.quoteAttachmentId)}`, {
          token: superToken,
          selectedOrgId: org.id,
        }),
        apiRequestWithSelectedOrg(request, 'GET', `/api/attachments/file/${encodeURIComponent(control.identity.personAttachmentId)}`, {
          token: superToken,
          selectedOrgId: org.id,
        }),
        apiRequestWithSelectedOrg(request, 'GET', `/api/forms/submissions/${encodeURIComponent(ids.formSubmissionId!)}`, {
          token: superToken,
          selectedOrgId: org.id,
        }),
        portalCall(request, 'GET', `/api/forms/form-submissions/${encodeURIComponent(ids.formPortalSubmissionId!)}`, {
          cookies: portalCookieHeaders(target.portalSession),
        }),
        apiRequestWithSelectedOrg(
          request,
          'GET',
          `/api/forms/submissions/${encodeURIComponent(ids.controlFormSubmissionId!)}`,
          { token: superToken, selectedOrgId: org.id },
        ),
        portalCall(
          request,
          'GET',
          `/api/forms/form-submissions/${encodeURIComponent(ids.controlFormPortalSubmissionId!)}`,
          { cookies: portalCookieHeaders(control.identity.portalSession) },
        ),
      ])

      expect(targetPersonRes.status()).toBe(200)
      const targetPersonJson = JSON.stringify(await readJsonSafe(targetPersonRes))
      expect(targetPersonJson).toContain(target.marker)
      expect(targetPersonJson).toContain(target.email)
      expect(targetPersonJson).toContain(target.phone)

      expect(controlPersonRes.status()).toBe(200)
      expect(JSON.stringify(await readJsonSafe(controlPersonRes))).toContain(control.identity.marker)

      expect(targetOrderRes.status()).toBe(200)
      const preOrderJson = JSON.stringify(await readJsonSafe(targetOrderRes))
      expect(preOrderJson).toContain(target.email)
      expect(preOrderJson).toContain(`STRIP_ME_${target.marker}`)
      expect(preOrderJson).toContain(`STRIP_ADDR_${target.marker}`)

      expect(targetBlobRes.status()).toBe(200)
      expect(await targetBlobRes.body()).toEqual(target.personAttachmentBytes)
      expect(quoteBlobRes.status()).toBe(200)
      expect(await quoteBlobRes.body()).toEqual(ids.quoteAttachmentBytes)
      expect(controlBlobRes.status()).toBe(200)
      expect(await controlBlobRes.body()).toEqual(control.identity.personAttachmentBytes)

      expect(preTargetPublicFormRes.status(), 'Pre-erasure target public Form submission readback must return 200').toBe(200)
      expect((await readJsonSafe<{ decoded_data?: Record<string, unknown> }>(preTargetPublicFormRes))?.decoded_data).toEqual({
        full_name: `Tandem Public ${target.marker}`,
        notes: `Tandem public note ${target.email}`,
      })

      expect(preTargetPortalFormRes.status(), 'Pre-erasure target portal Form submission readback must return 200').toBe(200)
      expect((await readJsonSafe<{ decoded_data?: Record<string, unknown> }>(preTargetPortalFormRes))?.decoded_data).toEqual({
        full_name: `Tandem Portal ${target.marker}`,
        notes: `Tandem portal note ${target.email}`,
      })

      expect(preCtrlPublicFormRes.status(), 'Pre-erasure control public Form submission readback must return 200').toBe(200)
      expect((await readJsonSafe<{ decoded_data?: Record<string, unknown> }>(preCtrlPublicFormRes))?.decoded_data).toEqual({
        full_name: `Control Public ${control.identity.marker}`,
        notes: `Control public note ${control.identity.email}`,
      })

      expect(preCtrlPortalFormRes.status(), 'Pre-erasure control portal Form submission readback must return 200').toBe(200)
      expect((await readJsonSafe<{ decoded_data?: Record<string, unknown> }>(preCtrlPortalFormRes))?.decoded_data).toEqual({
        full_name: `Control Portal ${control.identity.marker}`,
        notes: `Control portal note ${control.identity.email}`,
      })
    })()

    // Positive search & audit readbacks (run in parallel with core/opt-in readbacks)
    const searchAndAuditPromise = Promise.all([
      expect
        .poll(async () => {
          const res = await apiRequestWithSelectedOrg(
            request,
            'GET',
            `/api/search/search/global?q=${encodeURIComponent(target.marker)}&entityTypes=customers:customer_person_profile`,
            { token: superToken, selectedOrgId: org.id },
          )
          if (!res.ok()) return false
          const body = await readJsonSafe<{ results?: Array<{ recordId?: string; presenter?: { title?: string } }> }>(res)
          return (body?.results ?? []).some(
            (hit) => hit.recordId === target.personId || JSON.stringify(hit).includes(target.marker),
          )
        }, { intervals: [150, 300, 500], timeout: 6_000 })
        .toBe(true),
      expect
        .poll(async () => {
          const res = await apiRequestWithSelectedOrg(
            request,
            'GET',
            `/api/search/search/global?q=${encodeURIComponent(control.identity.marker)}&entityTypes=customers:customer_person_profile`,
            { token: superToken, selectedOrgId: org.id },
          )
          if (!res.ok()) return false
          const body = await readJsonSafe<{ results?: Array<{ recordId?: string; presenter?: { title?: string } }> }>(res)
          return (body?.results ?? []).some(
            (hit) => hit.recordId === control.identity.personId || JSON.stringify(hit).includes(control.identity.marker),
          )
        }, { intervals: [150, 300, 500], timeout: 6_000 })
        .toBe(true),
      expect
        .poll(async () => {
          const auditRes = await apiRequestWithSelectedOrg(
            request,
            'GET',
            `/api/audit_logs/audit-logs/actions?resourceId=${encodeURIComponent(target.personId)}`,
            { token: superToken, selectedOrgId: org.id },
          )
          if (!auditRes.ok()) return false
          return JSON.stringify(await readJsonSafe(auditRes)).includes(target.marker)
        }, { intervals: [150, 300, 500], timeout: 5_000 })
        .toBe(true),
    ])

    // Positive opt-in module pre-erasure readbacks (S3, agents, security, backups)
    const optInReadbacksPromise = Promise.all([
      (async () => {
        if (!enabledSet.has('storage_s3') || !s3Emulator) return
        expect(ids.targetS3AttachmentId).toBeTruthy()
        expect(ids.targetS3AttachmentKey).toBeTruthy()
        expect(ids.controlS3AttachmentId).toBeTruthy()
        expect(ids.controlS3AttachmentKey).toBeTruthy()
        expect(s3Emulator.hasObject(ids.targetS3AttachmentKey!), 'Target S3 attachment object must exist in disposable S3 emulator').toBe(true)
        expect(s3Emulator.hasObject(ids.controlS3AttachmentKey!), 'Control S3 attachment object must exist in disposable S3 emulator').toBe(true)

        const [targetS3BlobRes, controlS3BlobRes] = await Promise.all([
          apiRequestWithSelectedOrg(request, 'GET', `/api/attachments/file/${encodeURIComponent(ids.targetS3AttachmentId!)}`, {
            token: superToken,
            selectedOrgId: org.id,
          }),
          apiRequestWithSelectedOrg(request, 'GET', `/api/attachments/file/${encodeURIComponent(ids.controlS3AttachmentId!)}`, {
            token: superToken,
            selectedOrgId: org.id,
          }),
        ])
        expect(targetS3BlobRes.status(), 'Pre-erasure target S3 attachment readback must return 200').toBe(200)
        expect(await targetS3BlobRes.body()).toEqual(ids.targetS3AttachmentBytes)
        expect(controlS3BlobRes.status(), 'Pre-erasure control S3 attachment readback must return 200').toBe(200)
        expect(await controlS3BlobRes.body()).toEqual(ids.controlS3AttachmentBytes)
      })(),
      (async () => {
        if (!enabledSet.has('agent_orchestrator')) return
        const execPreRes = await apiRequestWithSelectedOrg(request, 'GET', '/api/agent_orchestrator/executions', {
          token: superToken,
          selectedOrgId: org.id,
        })
        expect(execPreRes.status(), 'GET /api/agent_orchestrator/executions must return 200 when agents are enabled').toBe(200)
        const execPreJson = JSON.stringify(await readJsonSafe(execPreRes))
        expect(execPreJson).toContain(target.marker)
        expect(execPreJson).toContain(control.identity.marker)

        if (s3Emulator) {
          expect(s3Emulator.hasObject(ids.agentRunArtifactS3Key!), 'Target agent-run-artifacts S3 object must exist before erasure').toBe(true)
          expect(s3Emulator.hasObject(ids.agentTraceArtifactS3Key!), 'Target agent-trace-artifacts S3 object must exist before erasure').toBe(true)
          expect(s3Emulator.hasObject(ids.agentTraceContentS3Key!), 'Target agent-trace-content S3 object must exist before erasure').toBe(true)
          expect(s3Emulator.hasObject(ids.controlAgentRunArtifactS3Key!), 'Control agent-run-artifacts S3 object must exist before erasure').toBe(true)
        }
      })(),
      (async () => {
        if (!enabledSet.has('security')) return
        const [targetMfaRes, controlMfaRes] = await Promise.all([
          apiRequestWithSelectedOrg(request, 'GET', '/api/security/mfa/methods', {
            token: target.staffToken,
            selectedOrgId: org.id,
          }),
          apiRequestWithSelectedOrg(request, 'GET', '/api/security/mfa/methods', {
            token: control.identity.staffToken,
            selectedOrgId: org.id,
          }),
        ])
        expect(targetMfaRes.status(), 'Pre-erasure target MFA methods must return 200').toBe(200)
        const targetMfaBody = await readJsonSafe<{ methods?: Array<{ type?: string }> }>(targetMfaRes)
        expect((targetMfaBody?.methods ?? []).some((m) => m.type === 'totp')).toBe(true)
        expect(controlMfaRes.status(), 'Pre-erasure control MFA methods must return 200').toBe(200)
        const controlMfaBody = await readJsonSafe<{ methods?: Array<{ type?: string }> }>(controlMfaRes)
        expect((controlMfaBody?.methods ?? []).some((m) => m.type === 'totp')).toBe(true)
      })(),
      (async () => {
        if (!enabledSet.has('backups')) return
        const backupsStatusRes = await apiRequestWithSelectedOrg(request, 'GET', '/api/backups/status', {
          token: superToken,
          selectedOrgId: org.id,
        })
        expect(backupsStatusRes.status(), 'GET /api/backups/status must return 200 when backups are enabled').toBe(200)
      })(),
    ])

    await Promise.all([coreAndFormsReadbackPromise, searchAndAuditPromise, optInReadbacksPromise])
  })

  test('2. exports all enabled subject-owning modules with scoped files and zero notCovered gaps', async ({
    request,
  }) => {
    expect(fixtures).not.toBeNull()
    const { org, target, control, seededModules, ids } = fixtures!
    const subjects = getTargetSubjects(target)
    const identifiers = getTargetIdentifiers(target)

    // 1. Resolve subjects by email — confirms person, portal user, and staff user all resolve cleanly
    const resolveRes = await apiRequest(request, 'POST', '/api/data_exit/subjects/resolve', {
      token: superToken,
      data: {
        organizationId: org.id,
        identifiers: [{ kind: 'email', value: target.email }],
      },
    })
    expect(resolveRes.status()).toBe(200)
    const resolved = await readJsonSafe<{
      scanIncomplete: boolean
      subjects: Array<{ kind: string; id: string }>
    }>(resolveRes)
    expect(resolved?.scanIncomplete).toBe(false)
    expect(resolved?.subjects).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'customers:person', id: target.personId }),
        expect.objectContaining({ kind: 'customer_accounts:user', id: target.portalUserId }),
        expect.objectContaining({ kind: 'auth:user', id: target.staffUserId }),
      ]),
    )

    // 2. Dry-run estimate — zero notCovered and zero unseeded enabled exportable classes
    const estimateRes = await apiRequest(request, 'POST', '/api/data_exit/subjects/estimate', {
      token: superToken,
      data: {
        organizationId: org.id,
        subjects: subjects.map(({ kind, id }) => ({ kind, id })),
        identifiers,
      },
    })
    expect(estimateRes.status()).toBe(200)
    const estimate = await readJsonSafe<{
      classes: Array<{ classId: string; moduleId: string; records: number; files: number; status: string }>
      totals: { records: number; files: number }
      notCovered: Array<{ moduleId: string; reason: string; tables?: string[] }>
    }>(estimateRes)
    expect(estimate?.notCovered).toEqual([])
    expect(estimate?.classes.every((c) => c.status === 'ok')).toBe(true)

    const seededClassIds = new Set(seededModules.flatMap((m) => m.classIds))
    const unseededExportClasses = (estimate?.classes ?? [])
      .filter((c) => !seededClassIds.has(c.classId) && !NON_SEEDED_PRIVACY_CLASS_IDS.has(c.classId))
      .map((c) => c.classId)
    expect(
      unseededExportClasses,
      `Every enabled exportable privacy class must be seeded in TC-PRIVACY-013 (no silent skips): found unseeded ${unseededExportClasses.join(', ')}`,
    ).toEqual([])

    // 3. Execute subject export with includeFiles: true
    const exportCreated = await createRun(request, superToken, {
      kind: 'subject',
      organizationId: org.id,
      subjects,
      identifiers,
      includeFiles: true,
    })
    expect(exportCreated.status).toBe(202)
    exportRunId = exportCreated.body!.runId!
    expect(exportRunId).toBeTruthy()

    const entries = await readRunArchive(request, superToken, exportRunId)
    expect(entries.has('subject.json')).toBe(true)
    expect(entries.has('index.json')).toBe(true)

    const subjectJsonRaw = entries.get('subject.json')!.toString('utf8')
    // Manifest must never leak raw lookup identifiers
    expect(subjectJsonRaw.toLowerCase()).not.toContain(target.email.toLowerCase())
    expect(subjectJsonRaw).not.toContain(target.phone)

    const subjectDoc = JSON.parse(subjectJsonRaw) as {
      format: string
      status: string
      classes: Array<{
        classId: string
        moduleId: string
        status: string
        errorCode: string | null
        sections: Array<{ key: string; file: string; records: number }>
      }>
      files: {
        ok: Array<{ attachmentId: string; fileName: string; path: string }>
        failed: Array<{ attachmentId: string; reason: string }>
      }
      notCovered: Array<{ moduleId: string; reason: string }>
    }

    expect(subjectDoc.format).toBe('open-mercato.data-exit.subject')
    expect(subjectDoc.status).toBe('complete')
    expect(subjectDoc.notCovered).toEqual([])
    expect(subjectDoc.files.failed).toEqual([])

    // 4. Scoped files assertions: target local + S3 attachments included with exact bytes, control attachments excluded
    const okAttachmentIds = new Set(subjectDoc.files.ok.map((f) => f.attachmentId))
    expect(okAttachmentIds.has(target.personAttachmentId)).toBe(true)
    expect(okAttachmentIds.has(ids.quoteAttachmentId)).toBe(true)
    expect(okAttachmentIds.has(control.identity.personAttachmentId)).toBe(false)
    expect(entries.get(`files/${target.personAttachmentId}`)).toEqual(target.personAttachmentBytes)
    expect(entries.get(`files/${ids.quoteAttachmentId}`)).toEqual(ids.quoteAttachmentBytes)
    expect(entries.has(`files/${control.identity.personAttachmentId}`)).toBe(false)

    if (ids.targetS3AttachmentId && ids.controlS3AttachmentId) {
      expect(okAttachmentIds.has(ids.targetS3AttachmentId), 'Target S3 attachment must be exported in files.ok').toBe(true)
      expect(okAttachmentIds.has(ids.controlS3AttachmentId), 'Control S3 attachment must NOT be exported').toBe(false)
      expect(entries.get(`files/${ids.targetS3AttachmentId}`)).toEqual(ids.targetS3AttachmentBytes)
      expect(entries.has(`files/${ids.controlS3AttachmentId}`)).toBe(false)
    }

    // 5. Assert every seeded module produced its expected export sections and non-empty archive rows
    for (const seeded of seededModules) {
      const modClasses = subjectDoc.classes.filter((c) => seeded.classIds.includes(c.classId))
      expect(
        modClasses.length,
        `Export manifest missing seeded class(es) ${seeded.classIds.join(', ')} for module ${seeded.moduleId}`,
      ).toBe(seeded.classIds.length)
      for (const cls of modClasses) {
        expect(cls.status, `Export class ${cls.classId} failed with ${cls.errorCode}`).toBe('done')
      }
      const sectionKeys = new Set(modClasses.flatMap((c) => c.sections.filter((s) => s.records > 0).map((s) => s.key)))
      for (const expectedKey of seeded.expectedExportSections) {
        expect(
          sectionKeys.has(expectedKey),
          `Module ${seeded.moduleId} export missing non-empty section "${expectedKey}" (actual: ${[...sectionKeys].join(', ')})`,
        ).toBe(true)
      }
      const archiveRows = readArchiveRows(entries, seeded.moduleId)
      expect(
        archiveRows.length,
        `Archive JSONL for module ${seeded.moduleId} must contain exported records`,
      ).toBeGreaterThan(0)
    }

    // 5b. Verify Forms export archive contains both public intake and portal-owned submissions with decrypted answers and excludes controls
    const formsArchiveRows = readArchiveRows(entries, 'forms')
    const formsArchiveText = JSON.stringify(formsArchiveRows)
    expect(formsArchiveText, 'Forms archive must include target public intake submission').toContain(ids.formSubmissionId!)
    expect(formsArchiveText, 'Forms archive must include target portal-owned submission').toContain(ids.formPortalSubmissionId!)
    expect(formsArchiveText, 'Forms archive must include target invitation').toContain(ids.formInvitationId!)
    expect(formsArchiveText, 'Forms archive must include decrypted public intake answers').toContain(`Tandem Public ${target.marker}`)
    expect(formsArchiveText, 'Forms archive must include decrypted portal answers').toContain(`Tandem Portal ${target.marker}`)
    expect(formsArchiveText, 'Forms archive must exclude control public submission').not.toContain(ids.controlFormSubmissionId!)
    expect(formsArchiveText, 'Forms archive must exclude control portal submission').not.toContain(ids.controlFormPortalSubmissionId!)
    expect(formsArchiveText, 'Forms archive must exclude control invitation').not.toContain(ids.controlFormInvitationId!)

    // 6. Verify independent positive control data never leaks into target export archive & secrets never appear
    let allJsonlText = ''
    for (const [name, buf] of entries) {
      if (name.endsWith('.jsonl')) {
        allJsonlText += `\n${buf.toString('utf8')}`
      }
    }
    expect(allJsonlText).not.toContain(control.identity.marker)
    expect(allJsonlText.toLowerCase()).not.toContain(control.identity.email.toLowerCase())
    expect(allJsonlText).not.toContain('"passwordHash"')
    expect(allJsonlText).not.toContain('"emailHash"')
    expect(allJsonlText).not.toContain('"secretAccessKey"')
    expect(allJsonlText).not.toContain('"codeHash"')
    expect(allJsonlText).not.toContain('"otpCodeHash"')
  })

  test('3. refuses strict hard-delete for legal-retained commercial order, then completes fallback erasure with empty notCovered and minimized certificate', async ({
    request,
  }) => {
    expect(fixtures).not.toBeNull()
    const { org, target, seededModules } = fixtures!
    const targetPayload = {
      subjects: getTargetSubjects(target).map(({ kind, id }) => ({ kind, id })),
      verifiedIdentifiers: getTargetIdentifiers(target),
    }

    // 1. Strict hard_delete preview MUST report zero notCovered AND refuse due to legal_retention on commercial order
    const strictPreviewRes = await apiRequest(request, 'POST', '/api/data_exit/subjects/erasure/preview', {
      token: superToken,
      data: {
        organizationId: org.id,
        mode: 'hard_delete',
        hardDeletePolicy: 'strict',
        target: targetPayload,
      },
    })
    expect(strictPreviewRes.status()).toBe(200)
    const strictPreview = await readJsonSafe<{
      canApply: boolean
      notCovered: Array<{ moduleId: string; reason: string }>
      blockers: Array<{ classId: string; table: string; reason: string; canFallbackAnonymize: boolean }>
    }>(strictPreviewRes)
    expect(strictPreview?.notCovered).toEqual([])
    expect(strictPreview?.canApply).toBe(false)
    expect(strictPreview?.blockers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          table: 'sales_orders',
          reason: 'legal_retention',
          canFallbackAnonymize: true,
        }),
        expect.objectContaining({
          classId: 'forms.submissions',
          table: 'forms_form_submission',
          reason: 'other_party',
          canFallbackAnonymize: true,
        }),
      ]),
    )

    // 2. Fallback hard_delete preview MUST succeed with zero blockers, zero notCovered, and all 3 erase phases active
    const fallbackPreviewRes = await apiRequest(request, 'POST', '/api/data_exit/subjects/erasure/preview', {
      token: superToken,
      data: {
        organizationId: org.id,
        mode: 'hard_delete',
        hardDeletePolicy: 'fallback_anonymize',
        target: targetPayload,
      },
    })
    expect(fallbackPreviewRes.status()).toBe(200)
    const preview = await readJsonSafe<{
      canApply: boolean
      planHash: string
      confirmationPhrase: string
      notCovered: Array<{ moduleId: string; reason: string }>
      blockers: Array<{ classId: string; table: string; reason: string }>
      classes: Array<{
        classId: string
        moduleId: string
        erasePhase: string
        status: string
        deleted: number
        anonymized: number
        retained: Array<{ table: string; reason: string; count: number }>
      }>
    }>(fallbackPreviewRes)
    expect(preview?.notCovered).toEqual([])
    expect(preview?.blockers).toEqual([])
    expect(preview?.canApply).toBe(true)
    expect(preview?.classes.some((c) => c.erasePhase === 'dependant')).toBe(true)
    expect(preview?.classes.some((c) => c.erasePhase === 'root')).toBe(true)
    expect(preview?.classes.some((c) => c.erasePhase === 'post_erase')).toBe(true)

    // Dynamic closure invariant: every seeded class must be 'ready' (non-zero match, not blocked/unsupported)
    for (const seeded of seededModules) {
      for (const classId of seeded.classIds) {
        const previewClass = preview?.classes.find((c) => c.classId === classId)
        expect(previewClass, `Erasure preview missing seeded class ${classId}`).toBeTruthy()
        expect(
          previewClass?.status,
          `Seeded class ${classId} must be ready in erasure preview (got ${previewClass?.status})`,
        ).toBe('ready')
      }
    }

    // Forms mixed-case fallback plan: hard-deletes portal-owned root (and targeted actors) while anonymizing public intake submission
    const formsPreviewClass = preview?.classes.find((c) => c.classId === 'forms.submissions')
    expect(formsPreviewClass?.deleted, 'Forms fallback preview must plan hard-delete for portal-owned root').toBeGreaterThan(0)
    expect(formsPreviewClass?.anonymized, 'Forms fallback preview must plan safe anonymization for public intake submission').toBeGreaterThan(0)

    if (fixtures!.enabledModules.includes('marketing_automation')) {
      const mktClass = preview?.classes.find((c) => c.classId === 'marketing_automation.contacts')
      expect(mktClass?.retained).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ table: 'marketing_consents', reason: 'legal_retention', count: 1 }),
          expect.objectContaining({ table: 'marketing_consent_events', reason: 'legal_retention', count: 1 }),
        ]),
      )
    }

    // 3. Apply erasure and drain worker queue
    const submitRes = await apiRequest(request, 'POST', '/api/data_exit/subjects/erasure', {
      token: superToken,
      data: {
        organizationId: org.id,
        mode: 'hard_delete',
        hardDeletePolicy: 'fallback_anonymize',
        target: targetPayload,
        planHash: preview!.planHash,
        confirmationText: preview!.confirmationPhrase,
        reasonCode: 'dsr_art17_request',
      },
    })
    expect(submitRes.status()).toBe(202)
    erasureRunId = (await readJsonSafe<{ runId: string }>(submitRes))!.runId
    expect(erasureRunId).toBeTruthy()

    await drainIntegrationQueue('data-exit-run')
    const detail = await getRunDetail(request, superToken, erasureRunId)
    expect(detail.body?.run.status).toBe('completed')

    // 4. Verify minimized Erasure Certificate with zero notCovered and valid SHA-256
    const certRes = await apiRequest(request, 'GET', `/api/data_exit/runs/${erasureRunId}/certificate`, {
      token: superToken,
    })
    expect(certRes.status()).toBe(200)
    expect(certRes.headers()['x-certificate-sha256']).toMatch(/^[0-9a-f]{64}$/)
    const certText = await certRes.text()
    const cert = JSON.parse(certText) as { notCovered?: unknown[]; certificateSha256?: string }
    expect(cert.notCovered ?? []).toEqual([])
    expect(cert.certificateSha256).toMatch(/^[0-9a-f]{64}$/)
    assertRecordContainsNoPii('Erasure certificate', certText, [target.marker, target.email, target.phone])
  })

  test('4. verifies post-erasure live list/detail/search/blob readback, exact legal-retention fields, and untouched positive controls', async ({
    request,
  }) => {
    expect(fixtures).not.toBeNull()
    const { org, target, control, ids, enabledModules, s3Emulator } = fixtures!
    const enabledSet = new Set(enabledModules)
    const forbidden = [target.marker, target.email, target.phone, target.nationalId]

    // 1. Live list/detail API readback across modules (zero erased name/email/phone)
    const [
      peopleSearchRes,
      personDetailRes,
      addressesRes,
      commentsRes,
      activitiesRes,
      portalUserRes,
      authUsersRes,
      quoteRes,
      staffAddrRes,
      staffCommentsRes,
      staffLeavesRes,
      plannerRes,
      examplePrioRes,
      warrantyClaimRes,
      warrantyRegRes,
      formInvRes,
      workflowInstRes,
      devicesRes,
      membershipsRes,
      docSharesRes,
      docLinksRes,
      phoneCallsRes,
      inboxEmailRes,
      pushDeliveriesRes,
      checkoutTxRes,
      auditRes,
    ] = await Promise.all([
      apiRequestWithSelectedOrg(request, 'GET', `/api/customers/people?search=${encodeURIComponent(target.marker)}`, {
        token: superToken,
        selectedOrgId: org.id,
      }),
      apiRequestWithSelectedOrg(request, 'GET', `/api/customers/people?id=${encodeURIComponent(target.personId)}`, {
        token: superToken,
        selectedOrgId: org.id,
      }),
      apiRequestWithSelectedOrg(request, 'GET', `/api/customers/addresses?entityId=${encodeURIComponent(target.personId)}`, {
        token: superToken,
        selectedOrgId: org.id,
      }),
      apiRequestWithSelectedOrg(request, 'GET', `/api/customers/comments?entityId=${encodeURIComponent(target.personId)}`, {
        token: superToken,
        selectedOrgId: org.id,
      }),
      apiRequestWithSelectedOrg(request, 'GET', `/api/customers/activities?entityId=${encodeURIComponent(target.personId)}`, {
        token: superToken,
        selectedOrgId: org.id,
      }),
      apiRequestWithSelectedOrg(request, 'GET', `/api/customer_accounts/admin/users/${encodeURIComponent(target.portalUserId)}`, {
        token: superToken,
        selectedOrgId: org.id,
      }),
      apiRequestWithSelectedOrg(request, 'GET', `/api/auth/users?search=${encodeURIComponent(target.email)}`, {
        token: superToken,
        selectedOrgId: org.id,
      }),
      apiRequestWithSelectedOrg(request, 'GET', `/api/sales/quotes?id=${encodeURIComponent(ids.quoteId)}`, {
        token: superToken,
        selectedOrgId: org.id,
      }),
      apiRequestWithSelectedOrg(request, 'GET', `/api/staff/addresses?entityId=${encodeURIComponent(target.teamMemberId)}`, {
        token: superToken,
        selectedOrgId: org.id,
      }),
      apiRequestWithSelectedOrg(request, 'GET', `/api/staff/comments?entityId=${encodeURIComponent(target.teamMemberId)}`, {
        token: superToken,
        selectedOrgId: org.id,
      }),
      apiRequestWithSelectedOrg(request, 'GET', `/api/staff/leave-requests?memberId=${encodeURIComponent(target.teamMemberId)}`, {
        token: superToken,
        selectedOrgId: org.id,
      }),
      apiRequestWithSelectedOrg(request, 'GET', `/api/planner/availability?subjectType=member&subjectIds=${encodeURIComponent(target.teamMemberId)}`, {
        token: superToken,
        selectedOrgId: org.id,
      }),
      apiRequestWithSelectedOrg(request, 'GET', `/api/example/customer-priorities?customerId=${encodeURIComponent(target.personId)}`, {
        token: superToken,
        selectedOrgId: org.id,
      }),
      apiRequestWithSelectedOrg(request, 'GET', `/api/warranty_claims?id=${encodeURIComponent(ids.warrantyClaimId ?? '')}`, {
        token: superToken,
        selectedOrgId: org.id,
      }),
      apiRequestWithSelectedOrg(request, 'GET', `/api/warranty_claims/registrations?customerId=${encodeURIComponent(target.personId)}`, {
        token: superToken,
        selectedOrgId: org.id,
      }),
      apiRequestWithSelectedOrg(request, 'GET', `/api/forms/distributions/${encodeURIComponent(ids.formDistributionId ?? '')}/invitations`, {
        token: superToken,
        selectedOrgId: org.id,
      }),
      apiRequestWithSelectedOrg(request, 'GET', `/api/workflows/instances/${encodeURIComponent(ids.workflowInstanceId ?? '')}`, {
        token: superToken,
        selectedOrgId: org.id,
      }),
      apiRequestWithSelectedOrg(request, 'GET', `/api/devices/admin/devices?userId=${encodeURIComponent(target.staffUserId)}`, {
        token: superToken,
        selectedOrgId: org.id,
      }),
      apiRequestWithSelectedOrg(request, 'GET', `/api/customer_groups/customer-groups/memberships?customerId=${encodeURIComponent(target.personId)}`, {
        token: superToken,
        selectedOrgId: org.id,
      }),
      apiRequestWithSelectedOrg(request, 'GET', `/api/documents/${encodeURIComponent(ids.documentId ?? '')}/shares`, {
        token: superToken,
        selectedOrgId: org.id,
      }),
      apiRequestWithSelectedOrg(request, 'GET', `/api/documents/${encodeURIComponent(ids.documentId ?? '')}/links`, {
        token: superToken,
        selectedOrgId: org.id,
      }),
      apiRequestWithSelectedOrg(request, 'GET', `/api/phone_calls/calls?id=${encodeURIComponent(ids.phoneCallId ?? '')}`, {
        token: superToken,
        selectedOrgId: org.id,
      }),
      apiRequestWithSelectedOrg(request, 'GET', `/api/inbox_ops/emails/${encodeURIComponent(ids.inboxEmailId ?? '')}`, {
        token: superToken,
        selectedOrgId: org.id,
      }),
      apiRequestWithSelectedOrg(request, 'GET', `/api/push_notifications/deliveries?userId=${encodeURIComponent(target.staffUserId)}`, {
        token: superToken,
        selectedOrgId: org.id,
      }),
      apiRequestWithSelectedOrg(request, 'GET', `/api/checkout/transactions/${encodeURIComponent(ids.checkoutTransactionId ?? '')}`, {
        token: superToken,
        selectedOrgId: org.id,
      }),
      apiRequestWithSelectedOrg(request, 'GET', `/api/audit_logs/audit-logs/actions?resourceId=${encodeURIComponent(target.personId)}`, {
        token: superToken,
        selectedOrgId: org.id,
      }),
    ])

    const apiChecks: Array<[string, Awaited<typeof peopleSearchRes>]> = [
      ['customers/people?search', peopleSearchRes],
      ['customers/people?id', personDetailRes],
      ['customers/addresses', addressesRes],
      ['customers/comments', commentsRes],
      ['customers/activities', activitiesRes],
      ['customer_accounts/admin/users', portalUserRes],
      ['auth/users?search', authUsersRes],
      ['sales/quotes', quoteRes],
      ['staff/addresses', staffAddrRes],
      ['staff/comments', staffCommentsRes],
      ['planner/availability', plannerRes],
      ['example/customer-priorities', examplePrioRes],
      ['warranty_claims', warrantyClaimRes],
      ['warranty_claims/registrations', warrantyRegRes],
      ['forms/invitations', formInvRes],
      ['workflows/instances', workflowInstRes],
      ['devices/admin/devices', devicesRes],
      ['customer_groups/memberships', membershipsRes],
      ['documents/shares', docSharesRes],
      ['documents/links', docLinksRes],
      ['phone_calls/calls', phoneCallsRes],
      ['inbox_ops/emails', inboxEmailRes],
      ['push_notifications/deliveries', pushDeliveriesRes],
      ['audit_logs/actions', auditRes],
    ]
    for (const [label, res] of apiChecks) {
      if (res.status() === 404) continue
      const body = await readJsonSafe(res)
      assertRecordContainsNoPii(label, body, forbidden)
    }

    // Staff employment block legal-retention contract: decided leave request keeps dates/status & member ref,
    // while free-text note and decision_comment MUST be scrubbed to null
    expect(staffLeavesRes.status()).toBe(200)
    const staffLeavesBody = await readJsonSafe<{
      items?: Array<{
        id?: string
        status?: string
        note?: string | null
        decision_comment?: string | null
        decisionComment?: string | null
        member?: { id?: string; displayName?: string }
      }>
    }>(staffLeavesRes)
    const retainedLeave = staffLeavesBody?.items?.find((item) => item.id === ids.staffLeaveRequestId)
    expect(retainedLeave, 'Decided leave request must remain legally retained').toBeTruthy()
    expect(retainedLeave?.status).toBe('approved')
    expect(retainedLeave?.note ?? null).toBeNull()
    expect(retainedLeave?.decision_comment ?? retainedLeave?.decisionComment ?? null).toBeNull()
    expect(retainedLeave?.member?.id).toBe(target.teamMemberId)

    // Checkout retained completed transaction: email, phone, and customerData must be stripped
    if (checkoutTxRes.status() === 200) {
      const txBody = await readJsonSafe<Record<string, unknown>>(checkoutTxRes)
      assertRecordContainsNoPii('checkout/transactions email/phone', txBody, [target.email, target.phone])
    }

    // 1b. Forms post-erasure readback, scrubbed encrypted answers, post-erasure write barrier, and intact controls
    const [
      postTargetPortalFormRes,
      postTargetPublicFormRes,
      postTargetPublicRevisionsRes,
      postTargetPublicAuditRes,
      postTargetReopenRes,
      postTargetAssignActorRes,
      postTargetPdfRes,
      postCtrlPublicFormRes,
      postCtrlPortalFormRes,
    ] = await Promise.all([
      apiRequestWithSelectedOrg(request, 'GET', `/api/forms/submissions/${encodeURIComponent(ids.formPortalSubmissionId!)}`, {
        token: superToken,
        selectedOrgId: org.id,
      }),
      apiRequestWithSelectedOrg(request, 'GET', `/api/forms/submissions/${encodeURIComponent(ids.formSubmissionId!)}`, {
        token: superToken,
        selectedOrgId: org.id,
      }),
      apiRequestWithSelectedOrg(
        request,
        'GET',
        `/api/forms/submissions/${encodeURIComponent(ids.formSubmissionId!)}/revisions`,
        { token: superToken, selectedOrgId: org.id },
      ),
      apiRequestWithSelectedOrg(
        request,
        'GET',
        `/api/forms/submissions/${encodeURIComponent(ids.formSubmissionId!)}/access-audit`,
        { token: superToken, selectedOrgId: org.id },
      ),
      apiRequestWithSelectedOrg(
        request,
        'POST',
        `/api/forms/submissions/${encodeURIComponent(ids.formSubmissionId!)}/reopen`,
        { token: superToken, selectedOrgId: org.id, data: {} },
      ),
      apiRequestWithSelectedOrg(
        request,
        'POST',
        `/api/forms/submissions/${encodeURIComponent(ids.formSubmissionId!)}/actors`,
        {
          token: superToken,
          selectedOrgId: org.id,
          data: { user_id: control.identity.portalUserId, role: 'participant' },
        },
      ),
      apiRequestWithSelectedOrg(
        request,
        'GET',
        `/api/forms/submissions/${encodeURIComponent(ids.formSubmissionId!)}/pdf`,
        { token: superToken, selectedOrgId: org.id },
      ),
      apiRequestWithSelectedOrg(
        request,
        'GET',
        `/api/forms/submissions/${encodeURIComponent(ids.controlFormSubmissionId!)}`,
        { token: superToken, selectedOrgId: org.id },
      ),
      apiRequestWithSelectedOrg(
        request,
        'GET',
        `/api/forms/submissions/${encodeURIComponent(ids.controlFormPortalSubmissionId!)}`,
        { token: superToken, selectedOrgId: org.id },
      ),
    ])

    // Target portal-owned root submission is physically hard-deleted
    expect(postTargetPortalFormRes.status(), 'Target portal Form submission must be hard-deleted (404)').toBe(404)

    // Target public intake submission is anonymized in place with tombstoned encrypted answers and erasedAt stamped
    expect(postTargetPublicFormRes.status(), 'Target public Form submission must remain readable as anonymized tombstone').toBe(200)
    const postTargetPublicFormBody = await readJsonSafe<{
      submission?: { anonymizedAt?: string | null; erasedAt?: string | null }
      decoded_data?: Record<string, unknown>
    }>(postTargetPublicFormRes)
    expect(postTargetPublicFormBody?.submission?.anonymizedAt, 'Anonymized public Form submission must stamp anonymizedAt').toBeTruthy()
    expect(postTargetPublicFormBody?.submission?.erasedAt, 'Anonymized public Form submission must stamp erasedAt').toBeTruthy()
    expect(postTargetPublicFormBody?.decoded_data).toEqual({
      full_name: '__anonymized__',
      notes: '__anonymized__',
    })
    assertRecordContainsNoPii('forms/submissions/public', postTargetPublicFormBody, forbidden)

    // Every revision of the anonymized public intake submission is stamped anonymized with null changeSummary and zero PII
    expect(postTargetPublicRevisionsRes.status()).toBe(200)
    const postTargetPublicRevisionsBody = await readJsonSafe<{
      revisions?: Array<{ anonymizedAt?: string | null; changeSummary?: string | null }>
    }>(postTargetPublicRevisionsRes)
    expect((postTargetPublicRevisionsBody?.revisions ?? []).length).toBeGreaterThanOrEqual(1)
    for (const rev of postTargetPublicRevisionsBody?.revisions ?? []) {
      expect(rev.anonymizedAt).toBeTruthy()
      expect(rev.changeSummary ?? null).toBeNull()
    }
    assertRecordContainsNoPii('forms/submissions/revisions', postTargetPublicRevisionsBody, forbidden)

    // Admin access-audit trail on the anonymized public intake submission survived untouched
    expect(postTargetPublicAuditRes.status()).toBe(200)
    const postTargetPublicAuditBody = await readJsonSafe<{ items?: Array<{ accessPurpose?: string }> }>(postTargetPublicAuditRes)
    expect((postTargetPublicAuditBody?.items ?? []).length).toBeGreaterThanOrEqual(1)

    // Invitation list: target recipient scrubbed while control recipient remains intact
    expect(formInvRes.status()).toBe(200)
    const formInvBody = await readJsonSafe<{
      items?: Array<{ id: string; recipientEmail: string | null; recipientName: string | null }>
    }>(formInvRes)
    const erasedFormInv = formInvBody?.items?.find((item) => item.id === ids.formInvitationId)
    const intactFormInv = formInvBody?.items?.find((item) => item.id === ids.controlFormInvitationId)
    expect(erasedFormInv, 'Target form invitation row must remain scrubbed').toBeTruthy()
    expect(erasedFormInv?.recipientEmail).toBeNull()
    expect(erasedFormInv?.recipientName).toBeNull()
    expect(intactFormInv?.recipientEmail).toBe(control.identity.email)
    expect(intactFormInv?.recipientName).toBe(`Control ${control.identity.marker}`)

    // Post-erasure write barrier: reopen, assignActor, and PDF regeneration all refuse with 409 SUBMISSION_ERASED
    expect(postTargetReopenRes.status(), 'Reopen on erased public Form submission must return 409').toBe(409)
    expect((await readJsonSafe<{ error?: string }>(postTargetReopenRes))?.error).toBe('SUBMISSION_ERASED')
    expect(postTargetAssignActorRes.status(), 'Assign actor on erased public Form submission must return 409').toBe(409)
    expect((await readJsonSafe<{ error?: string }>(postTargetAssignActorRes))?.error).toBe('SUBMISSION_ERASED')
    expect(postTargetPdfRes.status(), 'PDF regeneration on erased public Form submission must return 409').toBe(409)
    expect((await readJsonSafe<{ error?: string }>(postTargetPdfRes))?.error).toBe('SUBMISSION_ERASED')

    // Revoked public access token can neither read nor write back into the erased public intake submission
    await withCredentialIsolatedRequest(async (anonymous) => {
      const ip = uniqueClientIp()
      const [publicReadAfterRes, publicPatchAfterRes] = await Promise.all([
        anonymous.get(`/api/forms/public/submissions/${encodeURIComponent(ids.formSubmissionId!)}`, {
          headers: {
            'x-forwarded-for': ip,
            Authorization: `Bearer ${ids.formPublicAccessToken!}`,
          },
        }),
        anonymous.patch(`/api/forms/public/submissions/${encodeURIComponent(ids.formSubmissionId!)}`, {
          headers: {
            'Content-Type': 'application/json',
            'x-forwarded-for': ip,
            Authorization: `Bearer ${ids.formPublicAccessToken!}`,
          },
          data: {
            base_revision_id: ids.formPublicLastRevisionId!,
            patch: { full_name: 'Post-erasure refill attempt' },
          },
        }),
      ])
      expect(publicReadAfterRes.status(), 'Erased public Form access token read must be rejected (401)').toBe(401)
      expect(publicPatchAfterRes.status(), 'Erased public Form access token write must be rejected (401)').toBe(401)
    })

    // DB-level confirmation for Forms hard-delete (portal) and fallback anonymization + write barrier (public intake)
    await withClient(async (c) => {
      const [
        portalSubCount,
        portalRevCount,
        portalActorCount,
        publicSubRow,
        publicActorCount,
        publicInvRow,
      ] = await Promise.all([
        c.query<{ count: number }>('select count(*)::int as count from forms_form_submission where id = $1', [ids.formPortalSubmissionId]),
        c.query<{ count: number }>('select count(*)::int as count from forms_form_submission_revision where submission_id = $1', [ids.formPortalSubmissionId]),
        c.query<{ count: number }>('select count(*)::int as count from forms_form_submission_actor where submission_id = $1', [ids.formPortalSubmissionId]),
        c.query<{ anonymized_at: Date | null; erased_at: Date | null; pdf_snapshot_attachment_id: string | null }>(
          'select anonymized_at, erased_at, pdf_snapshot_attachment_id from forms_form_submission where id = $1',
          [ids.formSubmissionId],
        ),
        c.query<{ count: number }>('select count(*)::int as count from forms_form_submission_actor where submission_id = $1', [ids.formSubmissionId]),
        c.query<{ recipient_email: string | null; recipient_name: string | null; token_hash: string | null }>(
          'select recipient_email, recipient_name, token_hash from forms_invitation where id = $1',
          [ids.formInvitationId],
        ),
      ])
      expect(portalSubCount.rows[0]?.count, 'Target portal forms_form_submission must be hard-deleted').toBe(0)
      expect(portalRevCount.rows[0]?.count, 'Target portal forms_form_submission_revision must be hard-deleted').toBe(0)
      expect(portalActorCount.rows[0]?.count, 'Target portal forms_form_submission_actor must be hard-deleted').toBe(0)
      expect(publicSubRow.rows[0]?.anonymized_at, 'Target public forms_form_submission must have anonymized_at').toBeTruthy()
      expect(publicSubRow.rows[0]?.erased_at, 'Target public forms_form_submission must have erased_at').toBeTruthy()
      expect(publicSubRow.rows[0]?.pdf_snapshot_attachment_id).toBeNull()
      expect(publicActorCount.rows[0]?.count, 'Target public forms_form_submission_actor rows must be deleted').toBe(0)
      expect(publicInvRow.rows[0]?.recipient_email).toBeNull()
      expect(publicInvRow.rows[0]?.recipient_name).toBeNull()
      expect(publicInvRow.rows[0]?.token_hash).toBeNull()
    })

    // Control Forms submissions (both public intake and portal-owned) remain 100% intact
    expect(postCtrlPublicFormRes.status(), 'Control public Form submission must remain readable after target erasure').toBe(200)
    const postCtrlPublicFormBody = await readJsonSafe<{
      submission?: { anonymizedAt?: string | null; erasedAt?: string | null }
      decoded_data?: Record<string, unknown>
    }>(postCtrlPublicFormRes)
    expect(postCtrlPublicFormBody?.submission?.anonymizedAt ?? null).toBeNull()
    expect(postCtrlPublicFormBody?.submission?.erasedAt ?? null).toBeNull()
    expect(postCtrlPublicFormBody?.decoded_data).toEqual({
      full_name: `Control Public ${control.identity.marker}`,
      notes: `Control public note ${control.identity.email}`,
    })

    expect(postCtrlPortalFormRes.status(), 'Control portal Form submission must remain readable after target erasure').toBe(200)
    const postCtrlPortalFormBody = await readJsonSafe<{
      submission?: { anonymizedAt?: string | null; erasedAt?: string | null }
      decoded_data?: Record<string, unknown>
    }>(postCtrlPortalFormRes)
    expect(postCtrlPortalFormBody?.submission?.anonymizedAt ?? null).toBeNull()
    expect(postCtrlPortalFormBody?.submission?.erasedAt ?? null).toBeNull()
    expect(postCtrlPortalFormBody?.decoded_data).toEqual({
      full_name: `Control Portal ${control.identity.marker}`,
      notes: `Control portal note ${control.identity.email}`,
    })

    // Optional agent_orchestrator live readback when enabled (target erased, control intact)
    if (enabledSet.has('agent_orchestrator')) {
      const execRes = await apiRequestWithSelectedOrg(request, 'GET', '/api/agent_orchestrator/executions', {
        token: superToken,
        selectedOrgId: org.id,
      })
      expect(execRes.status(), 'Post-erasure GET /api/agent_orchestrator/executions must return 200').toBe(200)
      const execBody = await readJsonSafe(execRes)
      assertRecordContainsNoPii('agent_orchestrator/executions', execBody, forbidden)
      expect(JSON.stringify(execBody)).toContain(control.identity.marker)
    }

    // 2. Live search readback: ZERO matches for target name, email, or phone
    const [searchByName, searchByEmail, searchByPhone] = await Promise.all([
      apiRequestWithSelectedOrg(
        request,
        'GET',
        `/api/search/search/global?q=${encodeURIComponent(target.marker)}&entityTypes=customers:customer_person_profile`,
        { token: superToken, selectedOrgId: org.id },
      ),
      apiRequestWithSelectedOrg(
        request,
        'GET',
        `/api/search/search/global?q=${encodeURIComponent(target.email)}&entityTypes=customers:customer_person_profile`,
        { token: superToken, selectedOrgId: org.id },
      ),
      apiRequestWithSelectedOrg(
        request,
        'GET',
        `/api/search/search/global?q=${encodeURIComponent(target.phone)}&entityTypes=customers:customer_person_profile`,
        { token: superToken, selectedOrgId: org.id },
      ),
    ])
    for (const [qLabel, res] of [
      ['search by name', searchByName],
      ['search by email', searchByEmail],
      ['search by phone', searchByPhone],
    ] as const) {
      expect(res.status(), `${qLabel} should return 200`).toBe(200)
      const body = await readJsonSafe<{ results?: Array<{ recordId?: string; url?: string }> }>(res)
      const results = body?.results ?? []
      expect(
        results.some((hit) => hit.recordId === target.personId || hit.url?.includes(target.personId)),
        `${qLabel} must not return erased target person ${target.personId}`,
      ).toBe(false)
      assertRecordContainsNoPii(`${qLabel} results`, results, forbidden)
    }

    // 3. Live blob readback: erased target attachments MUST return 404 (not readable)
    const [erasedPersonBlobRes, erasedQuoteBlobRes] = await Promise.all([
      apiRequestWithSelectedOrg(request, 'GET', `/api/attachments/file/${encodeURIComponent(target.personAttachmentId)}`, {
        token: superToken,
        selectedOrgId: org.id,
      }),
      apiRequestWithSelectedOrg(request, 'GET', `/api/attachments/file/${encodeURIComponent(ids.quoteAttachmentId)}`, {
        token: superToken,
        selectedOrgId: org.id,
      }),
    ])
    expect(erasedPersonBlobRes.status(), 'Erased person attachment blob must return 404').toBe(404)
    expect(erasedQuoteBlobRes.status(), 'Erased quote attachment blob must return 404').toBe(404)

    // 3b. S3 storage post-erasure verification: target S3 attachment blob returns 404 & is deleted from S3 emulator,
    // while positive-control S3 attachment remains intact both in S3 emulator and via live API readback.
    if (enabledSet.has('storage_s3') && s3Emulator && ids.targetS3AttachmentId && ids.controlS3AttachmentId) {
      const [erasedS3BlobRes, ctrlS3BlobAfterRes] = await Promise.all([
        apiRequestWithSelectedOrg(request, 'GET', `/api/attachments/file/${encodeURIComponent(ids.targetS3AttachmentId)}`, {
          token: superToken,
          selectedOrgId: org.id,
        }),
        apiRequestWithSelectedOrg(request, 'GET', `/api/attachments/file/${encodeURIComponent(ids.controlS3AttachmentId)}`, {
          token: superToken,
          selectedOrgId: org.id,
        }),
      ])
      expect(erasedS3BlobRes.status(), 'Erased S3 attachment blob must return 404').toBe(404)
      expect(
        s3Emulator.hasObject(ids.targetS3AttachmentKey!),
        `Target S3 attachment object ${ids.targetS3AttachmentKey} must be deleted from S3`,
      ).toBe(false)
      expect(
        s3Emulator.wasDeleted(ids.targetS3AttachmentKey!),
        `Target S3 attachment object ${ids.targetS3AttachmentKey} must receive provider DELETE`,
      ).toBe(true)

      expect(ctrlS3BlobAfterRes.status(), 'Control S3 attachment must remain readable after target erasure').toBe(200)
      expect(await ctrlS3BlobAfterRes.body()).toEqual(ids.controlS3AttachmentBytes)
      expect(s3Emulator.hasObject(ids.controlS3AttachmentKey!), 'Control S3 attachment object must remain in S3').toBe(true)
      expect(s3Emulator.wasDeleted(ids.controlS3AttachmentKey!), 'Control S3 attachment must never be deleted').toBe(false)
    }

    // 4. Exact legal-retention allowlist verification on commercial sales order (live API + DB projection)
    const retainedOrderRes = await apiRequestWithSelectedOrg(
      request,
      'GET',
      `/api/sales/orders?id=${encodeURIComponent(ids.commercialOrderId)}`,
      { token: superToken, selectedOrgId: org.id },
    )
    expect(retainedOrderRes.status()).toBe(200)
    const retainedOrderBody = await readJsonSafe<{
      items?: Array<{
        id?: string
        customerSnapshot?: Record<string, unknown> | null
        billingAddressSnapshot?: Record<string, unknown> | null
        shippingAddressSnapshot?: Record<string, unknown> | null
        comments?: string | null
        customerReference?: string | null
        externalReference?: string | null
        metadata?: unknown
      }>
    }>(retainedOrderRes)
    const retainedOrder = retainedOrderBody?.items?.[0]
    expect(retainedOrder?.id, 'Commercial order must remain legally retained').toBe(ids.commercialOrderId)
    expect(retainedOrder?.comments ?? null).toBeNull()
    expect(retainedOrder?.customerReference ?? null).toBeNull()
    expect(retainedOrder?.externalReference ?? null).toBeNull()
    expect(retainedOrder?.metadata ?? null).toBeNull()

    // Exact customerSnapshot allowlist (VAT Directive 2006/112/EC Art. 226)
    const customerSnap = retainedOrder?.customerSnapshot ?? {}
    expect(Object.keys(customerSnap)).toEqual(['customer'])
    const innerCustomer = (customerSnap.customer ?? {}) as Record<string, unknown>
    for (const key of Object.keys(innerCustomer)) {
      expect(SALES_CUSTOMER_ALLOWED_KEYS.has(key), `Unexpected key "${key}" in retained customerSnapshot.customer`).toBe(true)
    }
    expect(innerCustomer.displayName).toBe(`Tandem ${target.marker}`)
    expect(innerCustomer).not.toHaveProperty('primaryEmail')
    expect(innerCustomer).not.toHaveProperty('primaryPhone')
    expect(innerCustomer).not.toHaveProperty('secretTag')
    if (innerCustomer.personProfile && typeof innerCustomer.personProfile === 'object') {
      const pp = innerCustomer.personProfile as Record<string, unknown>
      expect(Object.keys(pp).sort()).toEqual(['firstName', 'lastName'])
      expect(pp).not.toHaveProperty('email')
    }

    // Exact billing & shipping address allowlists
    const billingSnap = retainedOrder?.billingAddressSnapshot ?? {}
    for (const key of Object.keys(billingSnap)) {
      expect(SALES_ADDRESS_ALLOWED_KEYS.has(key), `Unexpected key "${key}" in retained billingAddressSnapshot`).toBe(true)
    }
    expect(billingSnap).not.toHaveProperty('email')
    expect(billingSnap).not.toHaveProperty('phone')
    expect(billingSnap).not.toHaveProperty('disallowedNote')
    expect(billingSnap.city).toBe('Berlin')

    const shippingSnap = retainedOrder?.shippingAddressSnapshot ?? {}
    for (const key of Object.keys(shippingSnap)) {
      expect(SALES_ADDRESS_ALLOWED_KEYS.has(key), `Unexpected key "${key}" in retained shippingAddressSnapshot`).toBe(true)
    }
    expect(shippingSnap).not.toHaveProperty('phone')
    expect(shippingSnap.city).toBe('Munich')

    // Verify tax_info allowlist, internal_notes nulling, and sales_notes deletion in DB
    await withClient(async (c) => {
      const orderDbRow = await c.query<{
        internal_notes: string | null
        comments: string | null
        tax_info: Record<string, unknown> | null
        customer_reference: string | null
        external_reference: string | null
      }>(
        `select internal_notes, comments, tax_info, customer_reference, external_reference
         from sales_orders where id = $1`,
        [ids.commercialOrderId],
      )
      const row = orderDbRow.rows[0]
      expect(row).toBeDefined()
      expect(row?.internal_notes).toBeNull()
      expect(row?.comments).toBeNull()
      expect(row?.customer_reference).toBeNull()
      expect(row?.external_reference).toBeNull()
      const taxInfo = row?.tax_info ?? {}
      for (const key of Object.keys(taxInfo)) {
        expect(SALES_TAX_ALLOWED_KEYS.has(key), `Unexpected key "${key}" in retained sales_orders.tax_info`).toBe(true)
      }
      expect(taxInfo).not.toHaveProperty('disallowedTaxMemo')
      expect(taxInfo.currencyCode).toBe('EUR')

      const noteCount = await c.query<{ count: number }>(
        'select count(*)::int as count from sales_notes where order_id = $1 or context_id = $1',
        [ids.commercialOrderId],
      )
      expect(noteCount.rows[0]?.count).toBe(0)

      // Confirm query_index re-indexed anonymized person root without PII and marked hard-deleted children deleted
      const personIndexRows = await c.query<{ doc: unknown }>(
        `select doc from entity_indexes
         where tenant_id = $1 and entity_id = $2 and deleted_at is null`,
        [org.tenantId, target.personId],
      )
      assertRecordContainsNoPii('entity_indexes (anonymized person)', personIndexRows.rows, forbidden)

      const deletedChildIndexCount = await c.query<{ count: number }>(
        `select count(*)::int as count from entity_indexes
         where tenant_id = $1 and entity_id in ($2, $3) and deleted_at is null`,
        [org.tenantId, target.addressId, ids.quoteId],
      )
      expect(deletedChildIndexCount.rows[0]?.count).toBe(0)
    })

    // 5. Independent Positive Controls: unrelated control subject, order, records, search, and blob MUST stay 100% intact
    const [
      ctrlPersonAfter,
      ctrlPortalAfter,
      ctrlOrderAfter,
      ctrlClaimAfter,
      ctrlPrioAfter,
      ctrlBlobAfter,
      ctrlSearchAfter,
    ] = await Promise.all([
      apiRequestWithSelectedOrg(request, 'GET', `/api/customers/people?id=${encodeURIComponent(control.identity.personId)}`, {
        token: superToken,
        selectedOrgId: org.id,
      }),
      apiRequestWithSelectedOrg(request, 'GET', `/api/customer_accounts/admin/users/${encodeURIComponent(control.identity.portalUserId)}`, {
        token: superToken,
        selectedOrgId: org.id,
      }),
      apiRequestWithSelectedOrg(request, 'GET', `/api/sales/orders?id=${encodeURIComponent(control.orderId)}`, {
        token: superToken,
        selectedOrgId: org.id,
      }),
      apiRequestWithSelectedOrg(request, 'GET', `/api/warranty_claims?id=${encodeURIComponent(control.warrantyClaimId)}`, {
        token: superToken,
        selectedOrgId: org.id,
      }),
      apiRequestWithSelectedOrg(request, 'GET', `/api/example/customer-priorities?customerId=${encodeURIComponent(control.identity.personId)}`, {
        token: superToken,
        selectedOrgId: org.id,
      }),
      apiRequestWithSelectedOrg(request, 'GET', `/api/attachments/file/${encodeURIComponent(control.identity.personAttachmentId)}`, {
        token: superToken,
        selectedOrgId: org.id,
      }),
      apiRequestWithSelectedOrg(
        request,
        'GET',
        `/api/search/search/global?q=${encodeURIComponent(control.identity.marker)}&entityTypes=customers:customer_person_profile`,
        { token: superToken, selectedOrgId: org.id },
      ),
    ])

    expect(ctrlPersonAfter.status()).toBe(200)
    const ctrlPersonJson = JSON.stringify(await readJsonSafe(ctrlPersonAfter))
    expect(ctrlPersonJson).toContain(control.identity.marker)
    expect(ctrlPersonJson).toContain(control.identity.email)
    expect(ctrlPersonJson).toContain(control.identity.phone)

    expect(ctrlPortalAfter.status()).toBe(200)
    expect(JSON.stringify(await readJsonSafe(ctrlPortalAfter))).toContain(control.identity.email)

    expect(ctrlOrderAfter.status()).toBe(200)
    const ctrlOrderJson = JSON.stringify(await readJsonSafe(ctrlOrderAfter))
    expect(ctrlOrderJson).toContain(`Control order comment ${control.identity.marker}`)
    expect(ctrlOrderJson).toContain(control.identity.email)

    expect(ctrlClaimAfter.status()).toBe(200)
    expect(JSON.stringify(await readJsonSafe(ctrlClaimAfter))).toContain(control.identity.marker)

    expect(ctrlPrioAfter.status()).toBe(200)
    expect(JSON.stringify(await readJsonSafe(ctrlPrioAfter))).toContain(control.identity.personId)

    expect(ctrlBlobAfter.status(), 'Control attachment blob must remain readable after target erasure').toBe(200)
    expect(await ctrlBlobAfter.body()).toEqual(control.identity.personAttachmentBytes)

    expect(ctrlSearchAfter.status()).toBe(200)
    const ctrlSearchBody = await readJsonSafe<{ results?: Array<{ recordId?: string; presenter?: { title?: string } }> }>(ctrlSearchAfter)
    expect(
      (ctrlSearchBody?.results ?? []).some(
        (hit) => hit.recordId === control.identity.personId || JSON.stringify(hit).includes(control.identity.marker),
      ),
      'Control person must remain searchable after target erasure',
    ).toBe(true)

    // 6. Opt-in Enterprise + marketing_automation post-erasure DB, S3 derived-store, retention, and positive-control verification
    if (enabledSet.has('security')) {
      const ctrlMfaAfterRes = await apiRequestWithSelectedOrg(request, 'GET', '/api/security/mfa/methods', {
        token: control.identity.staffToken,
        selectedOrgId: org.id,
      })
      expect(ctrlMfaAfterRes.status(), 'Control MFA methods must remain readable after target erasure').toBe(200)
      const ctrlMfaAfterBody = await readJsonSafe<{ methods?: Array<{ type?: string }> }>(ctrlMfaAfterRes)
      expect((ctrlMfaAfterBody?.methods ?? []).some((m) => m.type === 'totp')).toBe(true)

      await withClient(async (c) => {
        const targetMfaCount = await c.query<{ count: number }>(
          'select count(*)::int as count from user_mfa_methods where user_id = $1',
          [target.staffUserId],
        )
        const targetRecoveryCount = await c.query<{ count: number }>(
          'select count(*)::int as count from mfa_recovery_codes where user_id = $1',
          [target.staffUserId],
        )
        expect(targetMfaCount.rows[0]?.count, 'Target user_mfa_methods must be deleted').toBe(0)
        expect(targetRecoveryCount.rows[0]?.count, 'Target mfa_recovery_codes must be deleted').toBe(0)
      })
    }

    if (enabledSet.has('sso')) {
      await withClient(async (c) => {
        const [idCount, grantCount, deactCount, scimCount, cfgCount, ctrlIdCount] = await Promise.all([
          c.query<{ count: number }>('select count(*)::int as count from sso_identities where id = $1', [ids.ssoIdentityId]),
          c.query<{ count: number }>('select count(*)::int as count from sso_role_grants where id = $1', [ids.ssoRoleGrantId]),
          c.query<{ count: number }>('select count(*)::int as count from sso_user_deactivations where id = $1', [ids.ssoDeactivationId]),
          c.query<{ count: number }>('select count(*)::int as count from scim_provisioning_log where id = $1', [ids.ssoScimLogId]),
          c.query<{ count: number }>('select count(*)::int as count from sso_configs where id = $1', [ids.ssoConfigId]),
          c.query<{ count: number }>('select count(*)::int as count from sso_identities where id = $1', [ids.controlSsoIdentityId]),
        ])
        expect(idCount.rows[0]?.count, 'Target sso_identities must be deleted').toBe(0)
        expect(grantCount.rows[0]?.count, 'Target sso_role_grants must be deleted').toBe(0)
        expect(deactCount.rows[0]?.count, 'Target sso_user_deactivations must be deleted').toBe(0)
        expect(scimCount.rows[0]?.count, 'Target scim_provisioning_log must be deleted').toBe(0)
        expect(cfgCount.rows[0]?.count, 'Fixture sso_configs staff-attribution row must remain intact').toBe(1)
        expect(ctrlIdCount.rows[0]?.count, 'Control sso_identities must remain untouched').toBe(1)
      })
    }

    if (enabledSet.has('agent_orchestrator')) {
      await withClient(async (c) => {
        const [
          procCount,
          runCount,
          propCount,
          corrCount,
          grantCount,
          ctrlProcCount,
          ctrlRunCount,
          ctrlGrantCount,
        ] = await Promise.all([
          c.query<{ count: number }>('select count(*)::int as count from process_instances where id = $1', [ids.agentProcessInstanceId]),
          c.query<{ count: number }>('select count(*)::int as count from agent_runs where id = $1', [ids.agentRunId]),
          c.query<{ count: number }>('select count(*)::int as count from agent_proposals where id = $1', [ids.agentProposalId]),
          c.query<{ count: number }>('select count(*)::int as count from agent_corrections where id = $1', [ids.agentCorrectionId]),
          c.query<{ count: number }>('select count(*)::int as count from agent_delegation_grants where id = $1', [ids.agentDelegationGrantId]),
          c.query<{ count: number }>('select count(*)::int as count from process_instances where id = $1', [ids.controlAgentProcessInstanceId]),
          c.query<{ count: number }>('select count(*)::int as count from agent_runs where id = $1', [ids.controlAgentRunId]),
          c.query<{ count: number }>('select count(*)::int as count from agent_delegation_grants where id = $1', [ids.controlAgentDelegationGrantId]),
        ])
        expect(procCount.rows[0]?.count, 'Target process_instances must be deleted').toBe(0)
        expect(runCount.rows[0]?.count, 'Target agent_runs must be deleted').toBe(0)
        expect(propCount.rows[0]?.count, 'Target agent_proposals must be deleted').toBe(0)
        expect(corrCount.rows[0]?.count, 'Target agent_corrections must be deleted').toBe(0)
        expect(grantCount.rows[0]?.count, 'Target agent_delegation_grants must be deleted').toBe(0)
        expect(ctrlProcCount.rows[0]?.count, 'Control process_instances must remain intact').toBe(1)
        expect(ctrlRunCount.rows[0]?.count, 'Control agent_runs must remain intact').toBe(1)
        expect(ctrlGrantCount.rows[0]?.count, 'Control agent_delegation_grants must remain intact').toBe(1)

        if (s3Emulator && ids.agentRunArtifactId && ids.agentContextBundleId && ids.controlAgentRunArtifactId) {
          const [artCount, bundleCount, ctrlArtCount] = await Promise.all([
            c.query<{ count: number }>('select count(*)::int as count from agent_run_artifacts where id = $1', [ids.agentRunArtifactId]),
            c.query<{ count: number }>('select count(*)::int as count from agent_context_bundles where id = $1', [ids.agentContextBundleId]),
            c.query<{ count: number }>('select count(*)::int as count from agent_run_artifacts where id = $1', [ids.controlAgentRunArtifactId]),
          ])
          expect(artCount.rows[0]?.count, 'Target agent_run_artifacts must be deleted').toBe(0)
          expect(bundleCount.rows[0]?.count, 'Target agent_context_bundles must be deleted').toBe(0)
          expect(ctrlArtCount.rows[0]?.count, 'Control agent_run_artifacts must remain intact').toBe(1)
        }
      })

      if (s3Emulator && ids.agentRunArtifactS3Key && ids.agentTraceArtifactS3Key && ids.agentTraceContentS3Key && ids.controlAgentRunArtifactS3Key) {
        expect(s3Emulator.hasObject(ids.agentRunArtifactS3Key), 'Target agent-run-artifacts S3 object must be deleted').toBe(false)
        expect(s3Emulator.wasDeleted(ids.agentRunArtifactS3Key), 'Target agent-run-artifacts S3 object must receive provider DELETE').toBe(true)
        expect(s3Emulator.hasObject(ids.agentTraceArtifactS3Key), 'Target agent-trace-artifacts S3 object must be deleted').toBe(false)
        expect(s3Emulator.wasDeleted(ids.agentTraceArtifactS3Key), 'Target agent-trace-artifacts S3 object must receive provider DELETE').toBe(true)
        expect(s3Emulator.hasObject(ids.agentTraceContentS3Key), 'Target agent-trace-content S3 object must be deleted').toBe(false)
        expect(s3Emulator.wasDeleted(ids.agentTraceContentS3Key), 'Target agent-trace-content S3 object must receive provider DELETE').toBe(true)

        expect(s3Emulator.hasObject(ids.controlAgentRunArtifactS3Key), 'Control agent-run-artifacts S3 object must remain intact').toBe(true)
        expect(s3Emulator.wasDeleted(ids.controlAgentRunArtifactS3Key), 'Control agent-run-artifacts S3 object must never be deleted').toBe(false)
      }
    }

    if (enabledSet.has('marketing_automation')) {
      await withClient(async (c) => {
        const [
          prefCount,
          watchCount,
          scoreCount,
          refCodeCount,
          refRedeemCount,
          surveyCount,
          sendRow,
          sendEventRow,
          consentCount,
          consentEventCount,
          ctrlPrefCount,
          ctrlWatchCount,
          ctrlSendRow,
          ctrlConsentCount,
        ] = await Promise.all([
          c.query<{ count: number }>('select count(*)::int as count from marketing_contact_preferences where id = $1', [ids.marketingContactPrefId]),
          c.query<{ count: number }>('select count(*)::int as count from marketing_product_watches where id = $1', [ids.marketingProductWatchId]),
          c.query<{ count: number }>('select count(*)::int as count from marketing_customer_score_entries where id = $1', [ids.marketingScoreEntryId]),
          c.query<{ count: number }>('select count(*)::int as count from marketing_referral_codes where id = $1', [ids.marketingReferralCodeId]),
          c.query<{ count: number }>('select count(*)::int as count from marketing_referral_redemptions where id = $1', [ids.marketingReferralRedemptionId]),
          c.query<{ count: number }>('select count(*)::int as count from marketing_survey_prompts where id = $1', [ids.marketingSurveyPromptId]),
          c.query<{ subject_entity_id: string | null; suppression_reason: string | null }>(
            'select subject_entity_id, suppression_reason from marketing_message_sends where id = $1',
            [ids.marketingMessageSendId],
          ),
          c.query<{ link_url: string | null }>(
            'select link_url from marketing_message_send_events where id = $1',
            [ids.marketingMessageSendEventId],
          ),
          c.query<{ count: number }>('select count(*)::int as count from marketing_consents where id = $1', [ids.marketingConsentId]),
          c.query<{ count: number }>('select count(*)::int as count from marketing_consent_events where id = $1', [ids.marketingConsentEventId]),
          c.query<{ count: number }>('select count(*)::int as count from marketing_contact_preferences where id = $1 and subject_entity_id = $2', [ids.controlMarketingPrefId, control.identity.personId]),
          c.query<{ count: number }>('select count(*)::int as count from marketing_product_watches where id = $1 and subject_entity_id = $2', [ids.controlMarketingWatchId, control.identity.personId]),
          c.query<{ subject_entity_id: string | null }>('select subject_entity_id from marketing_message_sends where id = $1', [ids.controlMarketingSendId]),
          c.query<{ count: number }>('select count(*)::int as count from marketing_consents where id = $1 and subject_entity_id = $2', [ids.controlMarketingConsentId, control.identity.personId]),
        ])

        expect(prefCount.rows[0]?.count, 'Target marketing_contact_preferences must be deleted').toBe(0)
        expect(watchCount.rows[0]?.count, 'Target marketing_product_watches must be deleted').toBe(0)
        expect(scoreCount.rows[0]?.count, 'Target marketing_customer_score_entries must be deleted').toBe(0)
        expect(refCodeCount.rows[0]?.count, 'Target marketing_referral_codes must be deleted').toBe(0)
        expect(refRedeemCount.rows[0]?.count, 'Target marketing_referral_redemptions must be deleted').toBe(0)
        expect(surveyCount.rows[0]?.count, 'Target marketing_survey_prompts must be deleted').toBe(0)

        expect(sendRow.rows[0], 'Target marketing_message_sends row must remain anonymized').toBeDefined()
        expect(sendRow.rows[0]?.subject_entity_id).toBeNull()
        expect(sendRow.rows[0]?.suppression_reason).toBeNull()
        expect(sendEventRow.rows[0], 'Target marketing_message_send_events row must remain anonymized').toBeDefined()
        expect(sendEventRow.rows[0]?.link_url).toBeNull()

        expect(consentCount.rows[0]?.count, 'Target marketing_consents must remain legally retained').toBe(1)
        expect(consentEventCount.rows[0]?.count, 'Target marketing_consent_events must remain legally retained').toBe(1)

        expect(ctrlPrefCount.rows[0]?.count, 'Control marketing_contact_preferences must remain untouched').toBe(1)
        expect(ctrlWatchCount.rows[0]?.count, 'Control marketing_product_watches must remain untouched').toBe(1)
        expect(ctrlSendRow.rows[0]?.subject_entity_id, 'Control marketing_message_sends must keep subject_entity_id').toBe(control.identity.personId)
        expect(ctrlConsentCount.rows[0]?.count, 'Control marketing_consents must remain untouched').toBe(1)
      })
    }
  })
})
