import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createCustomerUserFixture,
  deleteCustomerUserFixture,
  portalCookieHeaders,
  portalLogin,
} from '@open-mercato/core/helpers/integration/customerAccountsFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  createDistributionFixture,
  createPublishedFormFixture,
  deleteDistributionIfExists,
  deleteFormIfExists,
  patchDistribution,
  portalCall,
  readDistribution,
} from '@open-mercato/core/helpers/integration/formsFixtures'

export const integrationMeta = {
  dependsOnModules: ['forms', 'customer_accounts'],
}

/**
 * TC-FORMS-DIST-004: sign-in distribution limits (closing date, pause, response
 * cap, and `allowMultipleSubmissions: false`) are enforced for signed-in portal
 * customers across start and submit, while forms without sign-in links keep
 * their unrestricted portal behavior.
 *
 * Source: issue #14657.
 */
test.describe('TC-FORMS-DIST-004: sign-in link limits enforced for signed-in customers', () => {
  test('enforces closesAt, pause, maxResponses, and allowMultipleSubmissions while keeping unlinked portal forms open', async ({
    request,
  }) => {
    test.setTimeout(180_000)

    const stamp = `${Date.now()}-${randomUUID().slice(0, 8)}`
    let adminToken: string | null = null
    const formIds: string[] = []
    const distributionIds: string[] = []
    const customerIds: string[] = []

    try {
      adminToken = await getAuthToken(request, 'admin')
      const { tenantId } = getTokenContext(adminToken)

      const customer1 = await createCustomerUserFixture(request, adminToken, {
        email: `qa-dist004-c1-${stamp}@test.local`,
        displayName: `QA DIST004 Customer 1 ${stamp}`,
      })
      customerIds.push(customer1.id)
      const session1 = await portalLogin(request, {
        email: customer1.email,
        password: customer1.password,
        tenantId,
      })
      const cookies1 = portalCookieHeaders(session1)

      const customer2 = await createCustomerUserFixture(request, adminToken, {
        email: `qa-dist004-c2-${stamp}@test.local`,
        displayName: `QA DIST004 Customer 2 ${stamp}`,
      })
      customerIds.push(customer2.id)
      const session2 = await portalLogin(request, {
        email: customer2.email,
        password: customer2.password,
        tenantId,
      })
      const cookies2 = portalCookieHeaders(session2)

      // ---------------------------------------------------------------------
      // 1) Closed sign-in link (`closesAt` in the past) -> start returns 410.
      // ---------------------------------------------------------------------
      const closedForm = await createPublishedFormFixture(request, adminToken, {
        name: `QA DIST004 closed ${stamp}`,
      })
      formIds.push(closedForm.formId)

      const closedDist = await createDistributionFixture(request, adminToken, closedForm.formId, {
        mode: 'open',
        requireCustomerAuth: true,
        allowMultipleSubmissions: false,
        maxResponses: 5,
        closesAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
      })
      distributionIds.push(closedDist.id)

      const closedStartRes = await portalCall(request, 'POST', '/api/forms/form-submissions', {
        cookies: cookies1,
        data: {
          form_key: closedForm.formKey,
          subject_type: 'customer',
          subject_id: customer1.id,
        },
      })
      const closedStartBody = await readJsonSafe<{ error?: string }>(closedStartRes)
      expect(
        closedStartRes.status(),
        `closed sign-in link start must return 410 (got ${closedStartRes.status()}: ${JSON.stringify(closedStartBody)})`,
      ).toBe(410)
      expect(closedStartBody?.error).toBe('GONE')

      // ---------------------------------------------------------------------
      // 2) Paused sign-in link -> start returns 410 with status="paused".
      // ---------------------------------------------------------------------
      const pausedForm = await createPublishedFormFixture(request, adminToken, {
        name: `QA DIST004 paused ${stamp}`,
      })
      formIds.push(pausedForm.formId)

      const pausedDist = await createDistributionFixture(request, adminToken, pausedForm.formId, {
        mode: 'open',
        requireCustomerAuth: true,
        allowMultipleSubmissions: true,
      })
      distributionIds.push(pausedDist.id)

      const pauseRes = await patchDistribution(request, adminToken, pausedDist.id, { status: 'paused' })
      expect(pauseRes.status(), 'pausing sign-in distribution should return 200').toBe(200)

      const pausedStartRes = await portalCall(request, 'POST', '/api/forms/form-submissions', {
        cookies: cookies1,
        data: {
          form_key: pausedForm.formKey,
          subject_type: 'customer',
          subject_id: customer1.id,
        },
      })
      const pausedStartBody = await readJsonSafe<{ error?: string; details?: { status?: string } | null }>(pausedStartRes)
      expect(
        pausedStartRes.status(),
        `paused sign-in link start must return 410 (got ${pausedStartRes.status()}: ${JSON.stringify(pausedStartBody)})`,
      ).toBe(410)
      expect(pausedStartBody?.error).toBe('GONE')
      expect(pausedStartBody?.details?.status).toBe('paused')

      // ---------------------------------------------------------------------
      // 3) maxResponses=1 on open sign-in link -> 1st succeeds & responseCount=1,
      //    pre-started 2nd draft submit AND subsequent start are refused (410).
      // ---------------------------------------------------------------------
      const cappedForm = await createPublishedFormFixture(request, adminToken, {
        name: `QA DIST004 capped ${stamp}`,
      })
      formIds.push(cappedForm.formId)

      const cappedDist = await createDistributionFixture(request, adminToken, cappedForm.formId, {
        mode: 'open',
        requireCustomerAuth: true,
        allowMultipleSubmissions: true,
        maxResponses: 1,
      })
      distributionIds.push(cappedDist.id)

      const capStart1Res = await portalCall(request, 'POST', '/api/forms/form-submissions', {
        cookies: cookies1,
        data: {
          form_key: cappedForm.formKey,
          subject_type: 'customer',
          subject_id: customer1.id,
        },
      })
      expect(capStart1Res.status(), '1st start on open capped sign-in link should return 201').toBe(201)
      const capStart1 = await readJsonSafe<{ submission?: { id?: string }; revision?: { id?: string } }>(capStart1Res)
      expect(capStart1?.submission?.id).toBeTruthy()
      expect(capStart1?.revision?.id).toBeTruthy()

      // Customer 2 starts while the slot is still open (race/pre-start case).
      const capStart2Res = await portalCall(request, 'POST', '/api/forms/form-submissions', {
        cookies: cookies2,
        data: {
          form_key: cappedForm.formKey,
          subject_type: 'customer',
          subject_id: customer2.id,
        },
      })
      expect(capStart2Res.status(), '2nd pre-start before 1st submit should return 201').toBe(201)
      const capStart2 = await readJsonSafe<{ submission?: { id?: string }; revision?: { id?: string } }>(capStart2Res)

      // Customer 1 submits -> 200 and responseCount becomes 1.
      const capSubmit1Res = await portalCall(
        request,
        'POST',
        `/api/forms/form-submissions/${capStart1!.submission!.id}/submit`,
        {
          cookies: cookies1,
          data: { base_revision_id: capStart1!.revision!.id },
        },
      )
      expect(
        capSubmit1Res.status(),
        `1st submit on capped sign-in link should return 200 (got ${capSubmit1Res.status()}: ${await capSubmit1Res.text()})`,
      ).toBe(200)

      const cappedAfter1 = await readDistribution(request, adminToken, cappedDist.id)
      expect(cappedAfter1?.responseCount, 'responseCount must increment to 1 after first portal submit').toBe(1)

      // Customer 2 attempts to submit their pre-started draft -> refused with 410 GONE, counter stays 1.
      const capSubmit2Res = await portalCall(
        request,
        'POST',
        `/api/forms/form-submissions/${capStart2!.submission!.id}/submit`,
        {
          cookies: cookies2,
          data: { base_revision_id: capStart2!.revision!.id },
        },
      )
      const capSubmit2Body = await readJsonSafe<{ error?: string }>(capSubmit2Res)
      expect(
        capSubmit2Res.status(),
        `2nd submit exceeding maxResponses=1 must return 410 (got ${capSubmit2Res.status()}: ${JSON.stringify(capSubmit2Body)})`,
      ).toBe(410)
      expect(capSubmit2Body?.error).toBe('GONE')

      const cappedAfter2 = await readDistribution(request, adminToken, cappedDist.id)
      expect(cappedAfter2?.responseCount, 'rejected 2nd submit must not increment responseCount').toBe(1)

      // Subsequent start after cap reached -> 410 GONE.
      const capStart3Res = await portalCall(request, 'POST', '/api/forms/form-submissions', {
        cookies: cookies2,
        data: {
          form_key: cappedForm.formKey,
          subject_type: 'customer',
          subject_id: customer2.id,
        },
      })
      const capStart3Body = await readJsonSafe<{ error?: string }>(capStart3Res)
      expect(capStart3Res.status(), 'start after maxResponses reached must return 410').toBe(410)
      expect(capStart3Body?.error).toBe('GONE')

      // ---------------------------------------------------------------------
      // 4) allowMultipleSubmissions=false -> 2nd start by same customer refused
      //    (409 ALREADY_SUBMITTED); a second customer can still submit.
      // ---------------------------------------------------------------------
      const singleForm = await createPublishedFormFixture(request, adminToken, {
        name: `QA DIST004 single-per-customer ${stamp}`,
      })
      formIds.push(singleForm.formId)

      const singleDist = await createDistributionFixture(request, adminToken, singleForm.formId, {
        mode: 'open',
        requireCustomerAuth: true,
        allowMultipleSubmissions: false,
        maxResponses: 5,
      })
      distributionIds.push(singleDist.id)

      const singleStart1Res = await portalCall(request, 'POST', '/api/forms/form-submissions', {
        cookies: cookies1,
        data: {
          form_key: singleForm.formKey,
          subject_type: 'customer',
          subject_id: customer1.id,
        },
      })
      expect(singleStart1Res.status(), '1st start on single-submission sign-in link should return 201').toBe(201)
      const singleStart1 = await readJsonSafe<{ submission?: { id?: string }; revision?: { id?: string } }>(singleStart1Res)

      // Pre-start a 2nd draft for the same customer before submitting the 1st.
      const singlePreDraftRes = await portalCall(request, 'POST', '/api/forms/form-submissions', {
        cookies: cookies1,
        data: {
          form_key: singleForm.formKey,
          subject_type: 'customer',
          subject_id: customer1.id,
        },
      })
      expect(singlePreDraftRes.status(), 'pre-started 2nd draft before 1st submit should return 201').toBe(201)
      const singlePreDraft = await readJsonSafe<{ submission?: { id?: string }; revision?: { id?: string } }>(singlePreDraftRes)

      const singleSubmit1Res = await portalCall(
        request,
        'POST',
        `/api/forms/form-submissions/${singleStart1!.submission!.id}/submit`,
        {
          cookies: cookies1,
          data: { base_revision_id: singleStart1!.revision!.id },
        },
      )
      expect(singleSubmit1Res.status(), '1st submit on single-submission sign-in link should return 200').toBe(200)

      // Submitting the pre-started 2nd draft must fail with 409 ALREADY_SUBMITTED and keep responseCount at 1.
      const singlePreDraftSubmitRes = await portalCall(
        request,
        'POST',
        `/api/forms/form-submissions/${singlePreDraft!.submission!.id}/submit`,
        {
          cookies: cookies1,
          data: { base_revision_id: singlePreDraft!.revision!.id },
        },
      )
      const singlePreDraftSubmitBody = await readJsonSafe<{ error?: string }>(singlePreDraftSubmitRes)
      expect(
        singlePreDraftSubmitRes.status(),
        `pre-started 2nd draft submit by same customer must return 409 (got ${singlePreDraftSubmitRes.status()}: ${JSON.stringify(singlePreDraftSubmitBody)})`,
      ).toBe(409)
      expect(singlePreDraftSubmitBody?.error).toBe('ALREADY_SUBMITTED')
      const singleDistAfterDupSubmit = await readDistribution(request, adminToken, singleDist.id)
      expect(singleDistAfterDupSubmit?.responseCount, 'refused duplicate draft submit must not increment responseCount').toBe(1)

      const singleRepeatStartRes = await portalCall(request, 'POST', '/api/forms/form-submissions', {
        cookies: cookies1,
        data: {
          form_key: singleForm.formKey,
          subject_type: 'customer',
          subject_id: customer1.id,
        },
      })
      const singleRepeatStartBody = await readJsonSafe<{ error?: string }>(singleRepeatStartRes)
      expect(
        singleRepeatStartRes.status(),
        `2nd start by same customer with allowMultipleSubmissions=false must return 409 (got ${singleRepeatStartRes.status()}: ${JSON.stringify(singleRepeatStartBody)})`,
      ).toBe(409)
      expect(singleRepeatStartBody?.error).toBe('ALREADY_SUBMITTED')

      // Scope & input validation checks: foreign-form distributionId -> 404, NUL-byte slug -> 422.
      const foreignDistRes = await portalCall(request, 'POST', '/api/forms/form-submissions', {
        cookies: cookies2,
        data: {
          form_key: singleForm.formKey,
          subject_type: 'customer',
          subject_id: customer2.id,
          distributionId: cappedDist.id,
        },
      })
      expect(foreignDistRes.status(), 'distributionId belonging to another form must return 404').toBe(404)

      const malformedSlugRes = await portalCall(request, 'POST', '/api/forms/form-submissions', {
        cookies: cookies2,
        data: {
          form_key: singleForm.formKey,
          subject_type: 'customer',
          subject_id: customer2.id,
          slug: 'bad\u0000slug',
        },
      })
      expect(malformedSlugRes.status(), 'malformed NUL-byte slug must fail validation with 422').toBe(422)

      // Different customer can still start and submit via the customer-session public submit path.
      const singleOtherStartRes = await portalCall(request, 'POST', '/api/forms/form-submissions', {
        cookies: cookies2,
        data: {
          form_key: singleForm.formKey,
          subject_type: 'customer',
          subject_id: customer2.id,
          distributionId: singleDist.id,
        },
      })
      expect(singleOtherStartRes.status(), 'different customer should still be allowed to start').toBe(201)
      const singleOtherStart = await readJsonSafe<{ submission?: { id?: string }; revision?: { id?: string } }>(singleOtherStartRes)
      const singleOtherSubmitRes = await portalCall(
        request,
        'POST',
        `/api/forms/public/submissions/${singleOtherStart!.submission!.id}/submit`,
        {
          cookies: cookies2,
          data: { base_revision_id: singleOtherStart!.revision!.id },
        },
      )
      expect(singleOtherSubmitRes.status(), 'different customer should still be allowed to submit via customer-session public submit').toBe(200)

      const singleDistAfter = await readDistribution(request, adminToken, singleDist.id)
      expect(singleDistAfter?.responseCount, 'two distinct customers should bring responseCount to 2').toBe(2)

      // ---------------------------------------------------------------------
      // 5) Control: a form WITHOUT any sign-in link still returns 201 and 200.
      // ---------------------------------------------------------------------
      const unlinkedForm = await createPublishedFormFixture(request, adminToken, {
        name: `QA DIST004 control no-link ${stamp}`,
      })
      formIds.push(unlinkedForm.formId)

      const controlStartRes = await portalCall(request, 'POST', '/api/forms/form-submissions', {
        cookies: cookies1,
        data: {
          form_key: unlinkedForm.formKey,
          subject_type: 'customer',
          subject_id: customer1.id,
        },
      })
      expect(controlStartRes.status(), 'control form without sign-in link must still return 201').toBe(201)
      const controlStart = await readJsonSafe<{ submission?: { id?: string }; revision?: { id?: string } }>(controlStartRes)

      const controlSubmitRes = await portalCall(
        request,
        'POST',
        `/api/forms/form-submissions/${controlStart!.submission!.id}/submit`,
        {
          cookies: cookies1,
          data: { base_revision_id: controlStart!.revision!.id },
        },
      )
      expect(controlSubmitRes.status(), 'control form without sign-in link must still submit with 200').toBe(200)
    } finally {
      for (const id of distributionIds) {
        await deleteDistributionIfExists(request, adminToken, id)
      }
      for (const id of customerIds) {
        await deleteCustomerUserFixture(request, adminToken, id)
      }
      for (const id of formIds) {
        await deleteFormIfExists(request, adminToken, id)
      }
    }
  })
})
