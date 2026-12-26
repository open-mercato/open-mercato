import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { apiRequestWithSelectedOrg } from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'
<<<<<<< HEAD
import { createExportOrganization, createRun, getRunDetail, readRunArchive, removeFixtures } from './helpers/dataExit'
=======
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
  seedTandemPrivacyFixtures,
  type TandemFixtureBundle,
} from './tandemPrivacyFixtures'
import { useRaisedExternalEmailBudget } from '@open-mercato/core/modules/messages/__integration__/scheduledSendFixtures'
>>>>>>> 849875fc14 (fix(communication_channels): enforce external email budget on channel test-send (#13919) (#14203))

export const integrationMeta = {
  dependsOnModules: ['data_exit', 'customers', 'customer_accounts', 'audit_logs'],
}

test('TC-PRIVACY-013: all enabled modules report zero notCovered gaps and complete export-then-erasure cleanly', async ({
  request,
}) => {
  expect(process.env.DATABASE_URL?.trim()).toBeTruthy()
  const token = await getAuthToken(request, 'superadmin')
  const cleanup: Array<() => Promise<unknown>> = []

  try {
    const org = await createExportOrganization(request, token)
    cleanup.unshift(org.remove)

    const suffix = randomUUID().replaceAll('-', '').slice(0, 12)
    const email = `privacy.013.${suffix}@example.com`

<<<<<<< HEAD
    const personRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/customers/people', {
      token,
      selectedOrgId: org.id,
      data: { firstName: 'Closure', lastName: 'Subject', displayName: `Closure Subject ${suffix}`, primaryEmail: email },
=======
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
  useRaisedExternalEmailBudget()
  let superToken = ''
  let fixtureRequest: APIRequestContext | undefined
  const attachmentCleanup: Array<() => Promise<unknown>> = []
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
    try {
      await removeFixtures([...attachmentCleanup, ...extraCleanup, ...sharedCleanup])
    } finally {
      await fixtureRequest?.dispose()
      fixtureRequest = undefined
      attachmentCleanup.length = 0
      sharedCleanup.length = 0
      exportRunId = ''
      erasureRunId = ''
      fixtures = null
    }
  })

  test('1. seeds all enabled subject-owning modules and confirms pre-erasure positive readbacks (list, detail, search, blobs, audit)', async ({
    request,
  }, testInfo) => {
    expect(process.env.DATABASE_URL?.trim(), 'DATABASE_URL must be provided by the integration runner').toBeTruthy()
    superToken = await getAuthToken(request, 'superadmin')
    fixtureRequest = await playwrightRequest.newContext({ baseURL: testInfo.project.use.baseURL })
    fixtures = await seedTandemPrivacyFixtures(fixtureRequest, superToken, sharedCleanup, attachmentCleanup)

    const { officialModulesRegistry, enabledModules, s3Emulator } = fixtures
    const enabledSet = new Set(enabledModules)
    if (officialModulesRegistry.activated.length === 0) {
      testInfo.annotations.push({
        type: 'official-modules-coverage',
        description: officialModulesRegistry.submoduleInstalled
          ? 'Official modules checkout present but no official modules activated. External official coverage was not exercised.'
          : 'Official modules checkout unavailable. External official coverage was not exercised.',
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
>>>>>>> 849875fc14 (fix(communication_channels): enforce external email budget on channel test-send (#13919) (#14203))
    })
    expect(personRes.status()).toBe(201)
    const personId = (await readJsonSafe<{ id?: string }>(personRes))?.id ?? ''
    expect(personId).toBeTruthy()

    // 1. Export subject first
    const exportCreated = await createRun(request, token, {
      kind: 'subject',
      organizationId: org.id,
      subjects: [{ kind: 'customers:person', id: personId, maskedLabel: 'C*** S***' }],
      identifiers: [{ kind: 'email', value: email }],
      includeFiles: false,
    })
    expect(exportCreated.status).toBe(202)
    const exportRunId = exportCreated.body!.runId!
    cleanup.unshift(() =>
      withClient(async (c) => {
        await c.query('delete from data_exit_parts where run_id = $1', [exportRunId])
        await c.query('delete from data_exit_run_items where run_id = $1', [exportRunId])
        await c.query('delete from data_exit_runs where id = $1', [exportRunId])
      }),
    )
    const entries = await readRunArchive(request, token, exportRunId)
    expect(entries.size).toBeGreaterThan(0)

    // 2. Preview hard delete — verify zero uncovered platform modules
    const previewRes = await apiRequest(request, 'POST', '/api/data_exit/subjects/erasure/preview', {
      token,
      data: {
        organizationId: org.id,
        mode: 'hard_delete',
        hardDeletePolicy: 'strict',
        target: {
          subjects: [{ kind: 'customers:person', id: personId }],
          verifiedIdentifiers: [{ kind: 'email', value: email }],
        },
      },
    })
    expect(previewRes.status()).toBe(200)
    const preview = await readJsonSafe<{
      canApply: boolean
      planHash: string
      confirmationPhrase: string
      notCovered: Array<{ moduleId: string; reason: string }>
      classes: Array<{ classId: string; erasePhase: string }>
    }>(previewRes)
    expect(preview?.canApply).toBe(true)
    expect(preview?.notCovered).toEqual([])
    expect(preview?.classes.some((c) => c.erasePhase === 'dependant')).toBe(true)
    expect(preview?.classes.some((c) => c.erasePhase === 'root')).toBe(true)
    expect(preview?.classes.some((c) => c.erasePhase === 'post_erase')).toBe(true)

    // 3. Apply permanent hard deletion
    const submitRes = await apiRequest(request, 'POST', '/api/data_exit/subjects/erasure', {
      token,
      data: {
        organizationId: org.id,
        mode: 'hard_delete',
        hardDeletePolicy: 'strict',
        target: {
          subjects: [{ kind: 'customers:person', id: personId }],
          verifiedIdentifiers: [{ kind: 'email', value: email }],
        },
        planHash: preview!.planHash,
        confirmationText: preview!.confirmationPhrase,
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

    const certRes = await apiRequest(request, 'GET', `/api/data_exit/runs/${runId}/certificate`, { token })
    expect(certRes.status()).toBe(200)
    const cert = await readJsonSafe<{ notCovered?: unknown[]; certificateSha256?: string }>(certRes)
    expect(cert?.notCovered ?? []).toEqual([])
    expect(cert?.certificateSha256).toMatch(/^[0-9a-f]{64}$/)
  } finally {
    await removeFixtures(cleanup)
  }
})
