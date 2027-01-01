import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import {
  apiRequest,
  getAuthToken,
  withCredentialIsolatedRequest,
} from '@open-mercato/core/helpers/integration/api'
import {
  apiRequestWithSelectedOrg,
  createOrganizationFixture,
  deleteOrganizationIfExists,
} from '@open-mercato/core/helpers/integration/authFixtures'
import {
  customerTestPassword,
  portalCookieHeaders,
  portalLogin,
} from '@open-mercato/core/helpers/integration/customerAccountsFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'
import { useRaisedExternalEmailBudget } from '@open-mercato/core/helpers/integration/externalEmailBudgetFixtures'
import {
  buildMinimalFormSchema,
  portalCall,
  uniqueClientIp,
  waitForAutosaveWindow,
} from '@open-mercato/core/helpers/integration/formsFixtures'

export const integrationMeta = {
  dependsOnModules: ['messages', 'configs'],
}

type ErasurePreviewResponse = {
  canApply: boolean
  planHash: string
  confirmationPhrase: string
  blockers: Array<{
    classId: string
    moduleId: string
    table: string
    count: number
    reason: string
    canFallbackAnonymize: boolean
  }>
  classes: Array<{
    classId: string
    moduleId: string
    status: string
    deleted: number
    anonymized: number
    blockers: Array<{
      table: string
      count: number
      reason: string
      canFallbackAnonymize: boolean
    }>
  }>
}

async function createPortalUserInOrg(
  request: APIRequestContext,
  token: string,
  orgId: string,
  input: { email: string; displayName: string },
): Promise<{ id: string; email: string; password: string }> {
  const password = customerTestPassword()
  const res = await apiRequestWithSelectedOrg(request, 'POST', '/api/customer_accounts/admin/users', {
    token,
    selectedOrgId: orgId,
    data: { email: input.email, password, displayName: input.displayName },
  })
  expect(res.status()).toBe(201)
  const id = (await readJsonSafe<{ user?: { id?: string } }>(res))?.user?.id ?? ''
  expect(id).toBeTruthy()
  return { id, email: input.email, password }
}

async function deletePortalUserInOrg(
  request: APIRequestContext,
  token: string,
  orgId: string,
  userId: string | null,
): Promise<void> {
  if (!userId) return
  await apiRequestWithSelectedOrg(request, 'DELETE', `/api/customer_accounts/admin/users/${userId}`, {
    token,
    selectedOrgId: orgId,
  }).catch(() => undefined)
}

async function createPublishedFormInOrg(
  request: APIRequestContext,
  token: string,
  orgId: string,
  suffix: string,
): Promise<{ formId: string; formKey: string; versionId: string }> {
  const formKey = `qa_forms_priv_${suffix}`.toLowerCase()
  const createRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/forms', {
    token,
    selectedOrgId: orgId,
    data: {
      key: formKey,
      name: `QA Forms Privacy ${suffix}`,
      defaultLocale: 'en',
      supportedLocales: ['en'],
    },
  })
  expect(createRes.status()).toBe(201)
  const formId = (await readJsonSafe<{ id?: string }>(createRes))?.id ?? ''
  expect(formId).toBeTruthy()

  const forkRes = await apiRequestWithSelectedOrg(request, 'POST', `/api/forms/${formId}/versions/fork`, {
    token,
    selectedOrgId: orgId,
    data: {},
  })
  expect(forkRes.status()).toBe(201)
  const versionId = (await readJsonSafe<{ versionId?: string }>(forkRes))?.versionId ?? ''
  expect(versionId).toBeTruthy()

  const patchRes = await apiRequestWithSelectedOrg(request, 'PATCH', `/api/forms/${formId}/versions/${versionId}`, {
    token,
    selectedOrgId: orgId,
    data: { schema: buildMinimalFormSchema(), roles: ['admin', 'participant'] },
  })
  expect(patchRes.ok()).toBeTruthy()

  const publishRes = await apiRequestWithSelectedOrg(
    request,
    'POST',
    `/api/forms/${formId}/versions/${versionId}/publish`,
    { token, selectedOrgId: orgId, data: {} },
  )
  expect(publishRes.status()).toBe(200)
  return { formId, formKey, versionId }
}

async function startAndSubmitPublicInvitation(args: {
  rawToken: string
  fullName: string
  notes: string
}): Promise<{ submissionId: string }> {
  let submissionId = ''
  await withCredentialIsolatedRequest(async (anonymous) => {
    const ip = uniqueClientIp()
    const startRes = await anonymous.post('/api/forms/public/start', {
      headers: { 'Content-Type': 'application/json', 'x-forwarded-for': ip },
      data: { token: args.rawToken },
    })
    const startBody = await readJsonSafe<{
      submission?: { id?: string }
      revision?: { id?: string }
      access_token?: string
    }>(startRes)
    expect(
      startRes.status(),
      `POST /api/forms/public/start failed: ${JSON.stringify(startBody)}`,
    ).toBe(201)
    submissionId = startBody?.submission?.id ?? ''
    const rev1Id = startBody?.revision?.id ?? ''
    const accessToken = startBody?.access_token ?? ''
    expect(submissionId).toBeTruthy()
    expect(rev1Id).toBeTruthy()
    expect(accessToken).toBeTruthy()

    await waitForAutosaveWindow()

    const saveRes = await anonymous.patch(`/api/forms/public/submissions/${submissionId}`, {
      headers: {
        'Content-Type': 'application/json',
        'x-forwarded-for': ip,
        Authorization: `Bearer ${accessToken}`,
      },
      data: {
        base_revision_id: rev1Id,
        patch: { full_name: args.fullName, notes: args.notes },
      },
    })
    const saveBody = await readJsonSafe<{ revision?: { id?: string } }>(saveRes)
    expect(
      saveRes.status(),
      `PATCH /api/forms/public/submissions/${submissionId} failed: ${JSON.stringify(saveBody)}`,
    ).toBe(200)
    const rev2Id = saveBody?.revision?.id ?? ''
    expect(rev2Id).toBeTruthy()

    const submitRes = await anonymous.post(`/api/forms/public/submissions/${submissionId}/submit`, {
      headers: {
        'Content-Type': 'application/json',
        'x-forwarded-for': ip,
        Authorization: `Bearer ${accessToken}`,
      },
      data: { base_revision_id: rev2Id },
    })
    expect(submitRes.status()).toBe(200)
  })
  return { submissionId }
}

async function startAndSubmitPortalForm(
  request: APIRequestContext,
  args: {
    email: string
    password: string
    tenantId: string
    formKey: string
    portalUserId: string
    fullName: string
    notes: string
  },
): Promise<{ submissionId: string }> {
  const session = await portalLogin(request, {
    email: args.email,
    password: args.password,
    tenantId: args.tenantId,
  })
  const cookies = portalCookieHeaders(session)

  const startRes = await portalCall(request, 'POST', '/api/forms/form-submissions', {
    cookies,
    data: {
      form_key: args.formKey,
      subject_type: 'customer',
      subject_id: args.portalUserId,
    },
  })
  const started = await readJsonSafe<{
    submission?: { id?: string }
    revision?: { id?: string }
  }>(startRes)
  expect(startRes.status(), `portal start failed: ${JSON.stringify(started)}`).toBe(201)
  const submissionId = started?.submission?.id ?? ''
  const rev1Id = started?.revision?.id ?? ''
  expect(submissionId).toBeTruthy()
  expect(rev1Id).toBeTruthy()

  await waitForAutosaveWindow()

  const saveRes = await portalCall(request, 'PATCH', `/api/forms/form-submissions/${submissionId}`, {
    cookies,
    data: {
      base_revision_id: rev1Id,
      patch: { full_name: args.fullName, notes: args.notes },
    },
  })
  const saved = await readJsonSafe<{ revision?: { id?: string } }>(saveRes)
  expect(saveRes.status(), `portal autosave failed: ${JSON.stringify(saved)}`).toBe(200)
  const rev2Id = saved?.revision?.id ?? ''
  expect(rev2Id).toBeTruthy()

  const submitRes = await portalCall(request, 'POST', `/api/forms/form-submissions/${submissionId}/submit`, {
    cookies,
    data: { base_revision_id: rev2Id },
  })
  expect(submitRes.status()).toBe(200)

  return { submissionId }
}

async function cleanupFormsOrgData(args: {
  submissionIds: string[]
  distributionId?: string | null
  formId?: string | null
  runIds: string[]
}) {
  await withClient(async (c) => {
    for (const runId of args.runIds) {
      await c.query('delete from data_exit_run_items where run_id = $1', [runId])
      await c.query('delete from data_exit_runs where id = $1', [runId])
    }
    for (const subId of args.submissionIds) {
      await c.query('delete from forms_consent_record where submission_id = $1', [subId])
      await c.query('delete from forms_form_access_audit where submission_id = $1', [subId])
      await c.query('delete from forms_form_attachment where submission_id = $1', [subId])
      await c.query('delete from forms_form_submission_actor where submission_id = $1', [subId])
      await c.query('delete from forms_form_submission_revision where submission_id = $1', [subId])
      await c.query('delete from forms_form_submission where id = $1', [subId])
    }
    if (args.distributionId) {
      await c.query('delete from forms_invitation where distribution_id = $1', [args.distributionId])
      await c.query('delete from forms_distribution where id = $1', [args.distributionId])
    }
    if (args.formId) {
      await c.query('delete from forms_form_version where form_id = $1', [args.formId])
      await c.query('delete from forms_form where id = $1', [args.formId])
    }
  })
}

test.describe('TC-FORMS-PRIV-001: Forms mixed-subject erasure fallback and fail-closed API regression', () => {
  useRaisedExternalEmailBudget()
  test('public/start and portal paths: strict hard_delete refuses with fallback option; approved fallback anonymizes public/start, hard-deletes portal, preserves admin audit and control', async ({
    request,
  }) => {
    test.setTimeout(180_000)
    const superToken = await getAuthToken(request, 'superadmin')
    const optionsRes = await apiRequest(request, 'GET', '/api/data_exit/options', { token: superToken })
    test.skip(optionsRes.status() === 404, 'Enterprise data_exit module is not enabled in this build')
    expect(optionsRes.status()).toBe(200)

    const { tenantId } = getTokenContext(superToken)
    const suffix = randomUUID().replaceAll('-', '').slice(0, 10)
    const orgId = await createOrganizationFixture(request, superToken, {
      name: `QA Forms Privacy ${suffix}`,
      tenantId,
    })

    const submissionIds: string[] = []
    const runIds: string[] = []
    let formId: string | null = null
    let distributionId: string | null = null
    let targetPortalUserId: string | null = null
    let controlPortalUserId: string | null = null

    try {
      const form = await createPublishedFormInOrg(request, superToken, orgId, suffix)
      formId = form.formId

      const distRes = await apiRequestWithSelectedOrg(request, 'POST', `/api/forms/${formId}/distributions`, {
        token: superToken,
        selectedOrgId: orgId,
        data: { mode: 'personal', defaultLocale: 'en' },
      })
      expect(distRes.status()).toBe(201)
      distributionId = (await readJsonSafe<{ id?: string }>(distRes))?.id ?? ''
      expect(distributionId).toBeTruthy()

      const targetEmail = `forms.priv.target.${suffix}@example.com`
      const controlEmail = `forms.priv.control.${suffix}@example.com`
      const targetMarker = `TARGET-${suffix}`
      const controlMarker = `CONTROL-${suffix}`

      const targetPersonRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/customers/people', {
        token: superToken,
        selectedOrgId: orgId,
        data: {
          firstName: 'Target',
          lastName: suffix,
          displayName: `Target ${targetMarker}`,
          primaryEmail: targetEmail,
        },
      })
      expect(targetPersonRes.status()).toBe(201)
      const targetPersonId = (await readJsonSafe<{ id?: string }>(targetPersonRes))?.id ?? ''
      expect(targetPersonId).toBeTruthy()

      const targetPortal = await createPortalUserInOrg(request, superToken, orgId, {
        email: targetEmail,
        displayName: `Portal ${targetMarker}`,
      })
      targetPortalUserId = targetPortal.id

      const controlPortal = await createPortalUserInOrg(request, superToken, orgId, {
        email: controlEmail,
        displayName: `Portal ${controlMarker}`,
      })
      controlPortalUserId = controlPortal.id

      const invRes = await apiRequestWithSelectedOrg(
        request,
        'POST',
        `/api/forms/distributions/${distributionId}/invitations`,
        {
          token: superToken,
          selectedOrgId: orgId,
          data: {
            recipients: [
              { email: targetEmail, name: `Public ${targetMarker}` },
              { email: controlEmail, name: `Public ${controlMarker}` },
            ],
          },
        },
      )
      expect(invRes.status()).toBe(201)
      const invBody = await readJsonSafe<{
        invitations?: Array<{ id: string; rawToken?: string; recipientEmail?: string }>
      }>(invRes)
      const invitations = invBody?.invitations ?? []
      expect(invitations.length).toBe(2)
      const targetInv = invitations[0]!
      const controlInv = invitations[1]!
      expect(targetInv.rawToken).toBeTruthy()
      expect(controlInv.rawToken).toBeTruthy()

      // Seed both public/start and portal submissions for target and independent control
      const targetPublic = await startAndSubmitPublicInvitation({
        rawToken: targetInv.rawToken!,
        fullName: `Public ${targetMarker}`,
        notes: `Public note ${targetEmail}`,
      })
      submissionIds.push(targetPublic.submissionId)

      const controlPublic = await startAndSubmitPublicInvitation({
        rawToken: controlInv.rawToken!,
        fullName: `Public ${controlMarker}`,
        notes: `Control note ${controlEmail}`,
      })
      submissionIds.push(controlPublic.submissionId)

      const targetPortalSub = await startAndSubmitPortalForm(request, {
        email: targetEmail,
        password: targetPortal.password,
        tenantId,
        formKey: form.formKey,
        portalUserId: targetPortal.id,
        fullName: `Portal ${targetMarker}`,
        notes: `Portal secret ${targetEmail}`,
      })
      submissionIds.push(targetPortalSub.submissionId)

      const controlPortalSub = await startAndSubmitPortalForm(request, {
        email: controlEmail,
        password: controlPortal.password,
        tenantId,
        formKey: form.formKey,
        portalUserId: controlPortal.id,
        fullName: `Portal ${controlMarker}`,
        notes: `Control portal ${controlEmail}`,
      })
      submissionIds.push(controlPortalSub.submissionId)

      // Admin pre-erasure read generates a real FormAccessAudit row for superadmin
      const preReadRes = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `/api/forms/submissions/${targetPublic.submissionId}`,
        { token: superToken, selectedOrgId: orgId },
      )
      expect(preReadRes.status()).toBe(200)
      const preReadBody = await readJsonSafe<{ decoded_data?: Record<string, unknown> }>(preReadRes)
      expect(preReadBody?.decoded_data?.full_name).toBe(`Public ${targetMarker}`)

      const targetPayload = {
        subjects: [
          { kind: 'customers:person', id: targetPersonId },
          { kind: 'customer_accounts:user', id: targetPortal.id },
        ],
        verifiedIdentifiers: [{ kind: 'email', value: targetEmail }],
      }

      // 1. Strict hard_delete preview MUST refuse with canFallbackAnonymize: true
      const strictPreviewRes = await apiRequest(request, 'POST', '/api/data_exit/subjects/erasure/preview', {
        token: superToken,
        data: {
          organizationId: orgId,
          mode: 'hard_delete',
          hardDeletePolicy: 'strict',
          target: targetPayload,
        },
      })
      expect(strictPreviewRes.status()).toBe(200)
      const strictPreview = await readJsonSafe<ErasurePreviewResponse>(strictPreviewRes)
      expect(strictPreview?.canApply).toBe(false)
      const strictFormsClass = strictPreview?.classes.find((c) => c.classId === 'forms.submissions')
      expect(strictFormsClass?.blockers).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            table: 'forms_form_submission',
            reason: 'other_party',
            canFallbackAnonymize: true,
          }),
        ]),
      )

      // 2. Fallback hard_delete preview MUST succeed with zero blockers and both delete + anonymize planned
      const fallbackPreviewRes = await apiRequest(request, 'POST', '/api/data_exit/subjects/erasure/preview', {
        token: superToken,
        data: {
          organizationId: orgId,
          mode: 'hard_delete',
          hardDeletePolicy: 'fallback_anonymize',
          target: targetPayload,
        },
      })
      expect(fallbackPreviewRes.status()).toBe(200)
      const fallbackPreview = await readJsonSafe<ErasurePreviewResponse>(fallbackPreviewRes)
      expect(fallbackPreview?.canApply).toBe(true)
      expect(fallbackPreview?.blockers).toEqual([])
      const fallbackFormsClass = fallbackPreview?.classes.find((c) => c.classId === 'forms.submissions')
      expect(fallbackFormsClass?.status).toBe('ready')
      expect(fallbackFormsClass?.deleted).toBeGreaterThan(0)
      expect(fallbackFormsClass?.anonymized).toBeGreaterThan(0)

      // 3. Apply approved fallback erasure via normal Data Exit API and receipts
      const applyRes = await apiRequest(request, 'POST', '/api/data_exit/subjects/erasure', {
        token: superToken,
        data: {
          organizationId: orgId,
          mode: 'hard_delete',
          hardDeletePolicy: 'fallback_anonymize',
          target: targetPayload,
          planHash: fallbackPreview!.planHash,
          confirmationText: fallbackPreview!.confirmationPhrase,
          reasonCode: 'dsr_art17_request',
          ticketRef: `FORMS-PRIV-${suffix}`,
        },
      })
      expect(applyRes.status()).toBe(202)
      const { runId } = (await readJsonSafe<{ runId: string }>(applyRes))!
      runIds.push(runId)

      await drainIntegrationQueue('data-exit-run')

      const runDetailRes = await apiRequest(request, 'GET', `/api/data_exit/runs/${runId}`, {
        token: superToken,
      })
      expect(runDetailRes.status()).toBe(200)
      const runDetail = await readJsonSafe<{ run?: { status?: string } }>(runDetailRes)
      expect(runDetail?.run?.status).toBe('completed')

      const certRes = await apiRequest(request, 'GET', `/api/data_exit/runs/${runId}/certificate`, {
        token: superToken,
      })
      expect(certRes.status()).toBe(200)
      const certText = await certRes.text()
      expect(certText).not.toContain(targetEmail)
      expect(certText).not.toContain(targetMarker)

      // 4. Post-erasure verification:
      // Portal submission is physically hard-deleted
      const deletedPortalRes = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `/api/forms/submissions/${targetPortalSub.submissionId}`,
        { token: superToken, selectedOrgId: orgId },
      )
      expect(deletedPortalRes.status()).toBe(404)

      // Public/start submission is anonymized in place with all encrypted answers tombstoned
      const postPublicRes = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `/api/forms/submissions/${targetPublic.submissionId}`,
        { token: superToken, selectedOrgId: orgId },
      )
      expect(postPublicRes.status()).toBe(200)
      const postPublicBody = await readJsonSafe<{
        submission?: { anonymizedAt?: string | null }
        decoded_data?: Record<string, unknown>
      }>(postPublicRes)
      expect(postPublicBody?.submission?.anonymizedAt).toBeTruthy()
      expect(postPublicBody?.decoded_data).toEqual({
        full_name: '__anonymized__',
        notes: '__anonymized__',
      })

      // Target invitation PII is scrubbed while control invitation remains intact
      const invListRes = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `/api/forms/distributions/${distributionId}/invitations`,
        { token: superToken, selectedOrgId: orgId },
      )
      expect(invListRes.status()).toBe(200)
      const invListBody = await readJsonSafe<{
        items?: Array<{ id: string; recipientEmail: string | null; recipientName: string | null }>
      }>(invListRes)
      const erasedInv = invListBody?.items?.find((item) => item.id === targetInv.id)
      const intactInv = invListBody?.items?.find((item) => item.id === controlInv.id)
      expect(erasedInv?.recipientEmail).toBeNull()
      expect(erasedInv?.recipientName).toBeNull()
      expect(intactInv?.recipientEmail).toBe(controlEmail)

      // Admin access-audit trail on the anonymized public submission survived untouched
      const auditRes = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `/api/forms/submissions/${targetPublic.submissionId}/access-audit`,
        { token: superToken, selectedOrgId: orgId },
      )
      expect(auditRes.status()).toBe(200)
      const auditBody = await readJsonSafe<{ items?: Array<{ accessPurpose?: string }> }>(auditRes)
      expect((auditBody?.items ?? []).length).toBeGreaterThanOrEqual(1)

      // Control submissions (both public/start and portal) remain 100% intact
      const controlPubRes = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `/api/forms/submissions/${controlPublic.submissionId}`,
        { token: superToken, selectedOrgId: orgId },
      )
      expect(controlPubRes.status()).toBe(200)
      expect((await readJsonSafe<{ decoded_data?: Record<string, unknown> }>(controlPubRes))?.decoded_data).toEqual({
        full_name: `Public ${controlMarker}`,
        notes: `Control note ${controlEmail}`,
      })

      const controlPortRes = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `/api/forms/submissions/${controlPortalSub.submissionId}`,
        { token: superToken, selectedOrgId: orgId },
      )
      expect(controlPortRes.status()).toBe(200)
      expect((await readJsonSafe<{ decoded_data?: Record<string, unknown> }>(controlPortRes))?.decoded_data).toEqual({
        full_name: `Portal ${controlMarker}`,
        notes: `Control portal ${controlEmail}`,
      })
    } finally {
      await cleanupFormsOrgData({ submissionIds, distributionId, formId, runIds })
      await deletePortalUserInOrg(request, superToken, orgId, targetPortalUserId)
      await deletePortalUserInOrg(request, superToken, orgId, controlPortalUserId)
      await deleteOrganizationIfExists(request, superToken, orgId)
    }
  })

  test('unsafe co-respondent refusal: fails closed with canFallbackAnonymize=false for both public/start and portal shared submissions', async ({
    request,
  }) => {
    test.setTimeout(180_000)
    const superToken = await getAuthToken(request, 'superadmin')
    const optionsRes = await apiRequest(request, 'GET', '/api/data_exit/options', { token: superToken })
    test.skip(optionsRes.status() === 404, 'Enterprise data_exit module is not enabled in this build')
    expect(optionsRes.status()).toBe(200)

    const { tenantId } = getTokenContext(superToken)
    const suffix = randomUUID().replaceAll('-', '').slice(0, 10)
    const orgId = await createOrganizationFixture(request, superToken, {
      name: `QA Forms Privacy Unsafe ${suffix}`,
      tenantId,
    })

    const submissionIds: string[] = []
    const runIds: string[] = []
    let formId: string | null = null
    let distributionId: string | null = null
    let portalTargetId: string | null = null
    let coRespondentId: string | null = null

    try {
      const form = await createPublishedFormInOrg(request, superToken, orgId, `unsafe_${suffix}`)
      formId = form.formId

      const distRes = await apiRequestWithSelectedOrg(request, 'POST', `/api/forms/${formId}/distributions`, {
        token: superToken,
        selectedOrgId: orgId,
        data: { mode: 'personal', defaultLocale: 'en' },
      })
      expect(distRes.status()).toBe(201)
      distributionId = (await readJsonSafe<{ id?: string }>(distRes))?.id ?? ''

      const publicTargetEmail = `forms.unsafe.pub.${suffix}@example.com`
      const portalTargetEmail = `forms.unsafe.portal.${suffix}@example.com`
      const coRespEmail = `forms.unsafe.coresp.${suffix}@example.com`

      const personRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/customers/people', {
        token: superToken,
        selectedOrgId: orgId,
        data: {
          firstName: 'Unsafe',
          lastName: suffix,
          displayName: `Unsafe Public ${suffix}`,
          primaryEmail: publicTargetEmail,
        },
      })
      expect(personRes.status()).toBe(201)
      const publicPersonId = (await readJsonSafe<{ id?: string }>(personRes))?.id ?? ''

      const portalTarget = await createPortalUserInOrg(request, superToken, orgId, {
        email: portalTargetEmail,
        displayName: `Unsafe Portal ${suffix}`,
      })
      portalTargetId = portalTarget.id

      const coRespondent = await createPortalUserInOrg(request, superToken, orgId, {
        email: coRespEmail,
        displayName: `Co Respondent ${suffix}`,
      })
      coRespondentId = coRespondent.id

      const invRes = await apiRequestWithSelectedOrg(
        request,
        'POST',
        `/api/forms/distributions/${distributionId}/invitations`,
        {
          token: superToken,
          selectedOrgId: orgId,
          data: { recipients: [{ email: publicTargetEmail, name: `Unsafe Public ${suffix}` }] },
        },
      )
      expect(invRes.status()).toBe(201)
      const rawToken = (await readJsonSafe<{ invitations?: Array<{ rawToken?: string }> }>(invRes))?.invitations?.[0]?.rawToken ?? ''
      expect(rawToken).toBeTruthy()

      const pubSub = await startAndSubmitPublicInvitation({
        rawToken,
        fullName: `Unsafe Public ${suffix}`,
        notes: 'Shared public notes',
      })
      submissionIds.push(pubSub.submissionId)

      const portalSub = await startAndSubmitPortalForm(request, {
        email: portalTargetEmail,
        password: portalTarget.password,
        tenantId,
        formKey: form.formKey,
        portalUserId: portalTarget.id,
        fullName: `Unsafe Portal ${suffix}`,
        notes: 'Shared portal notes',
      })
      submissionIds.push(portalSub.submissionId)

      // Assign second actor (co-respondent) to both submissions via the real admin actors API
      for (const subId of [pubSub.submissionId, portalSub.submissionId]) {
        const assignRes = await apiRequestWithSelectedOrg(
          request,
          'POST',
          `/api/forms/submissions/${subId}/actors`,
          {
            token: superToken,
            selectedOrgId: orgId,
            data: { user_id: coRespondent.id, role: 'participant' },
          },
        )
        expect(assignRes.status()).toBe(201)
      }

      // 1. Public/start submission with co-respondent MUST fail closed even with fallback_anonymize
      const pubPreviewRes = await apiRequest(request, 'POST', '/api/data_exit/subjects/erasure/preview', {
        token: superToken,
        data: {
          organizationId: orgId,
          mode: 'hard_delete',
          hardDeletePolicy: 'fallback_anonymize',
          target: {
            subjects: [{ kind: 'customers:person', id: publicPersonId }],
            verifiedIdentifiers: [{ kind: 'email', value: publicTargetEmail }],
          },
        },
      })
      expect(pubPreviewRes.status()).toBe(200)
      const pubPreview = await readJsonSafe<ErasurePreviewResponse>(pubPreviewRes)
      expect(pubPreview?.canApply).toBe(false)
      expect(pubPreview?.classes.find((c) => c.classId === 'forms.submissions')?.blockers).toEqual([
        expect.objectContaining({
          table: 'forms_form_submission',
          reason: 'other_party',
          canFallbackAnonymize: false,
        }),
      ])

      // 2. Portal submission with co-respondent MUST fail closed even with fallback_anonymize
      const portalPreviewRes = await apiRequest(request, 'POST', '/api/data_exit/subjects/erasure/preview', {
        token: superToken,
        data: {
          organizationId: orgId,
          mode: 'hard_delete',
          hardDeletePolicy: 'fallback_anonymize',
          target: {
            subjects: [{ kind: 'customer_accounts:user', id: portalTarget.id }],
            verifiedIdentifiers: [{ kind: 'email', value: portalTargetEmail }],
          },
        },
      })
      expect(portalPreviewRes.status()).toBe(200)
      const portalPreview = await readJsonSafe<ErasurePreviewResponse>(portalPreviewRes)
      expect(portalPreview?.canApply).toBe(false)
      expect(portalPreview?.classes.find((c) => c.classId === 'forms.submissions')?.blockers).toEqual([
        expect.objectContaining({
          table: 'forms_form_submission',
          reason: 'other_party',
          canFallbackAnonymize: false,
        }),
      ])

      // Both submissions remain completely untouched
      const pubCheck = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `/api/forms/submissions/${pubSub.submissionId}`,
        { token: superToken, selectedOrgId: orgId },
      )
      expect(pubCheck.status()).toBe(200)
      expect((await readJsonSafe<{ decoded_data?: Record<string, unknown> }>(pubCheck))?.decoded_data?.full_name).toBe(
        `Unsafe Public ${suffix}`,
      )

      const portalCheck = await apiRequestWithSelectedOrg(
        request,
        'GET',
        `/api/forms/submissions/${portalSub.submissionId}`,
        { token: superToken, selectedOrgId: orgId },
      )
      expect(portalCheck.status()).toBe(200)
      expect((await readJsonSafe<{ decoded_data?: Record<string, unknown> }>(portalCheck))?.decoded_data?.full_name).toBe(
        `Unsafe Portal ${suffix}`,
      )
    } finally {
      await cleanupFormsOrgData({ submissionIds, distributionId, formId, runIds })
      await deletePortalUserInOrg(request, superToken, orgId, portalTargetId)
      await deletePortalUserInOrg(request, superToken, orgId, coRespondentId)
      await deleteOrganizationIfExists(request, superToken, orgId)
    }
  })
})
