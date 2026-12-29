import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  createAnonymousRunFixture,
  deleteDistributionIfExists,
  deleteFormIfExists,
  publicAutosave,
  publicSubmit,
  waitForAutosaveWindow,
} from '@open-mercato/core/helpers/integration/formsFixtures'

export const integrationMeta = { dependsOnModules: ['auth', 'forms', 'audit_logs'] }

test('TC-FORMS-SUB-020 records each respondent and staff write against the same submission', async ({ request }) => {
  const token = await getAuthToken(request, 'admin')
  const { tenantId, organizationId, userId } = getTokenScope(token)

  await withCredentialIsolatedRequest(async (anonymous) => {
    const run = await createAnonymousRunFixture(request, anonymous, token)
    const { submissionId, clientIp } = run
    const path = `/api/forms/submissions/${submissionId}`
    const scope = [tenantId, organizationId, submissionId]
    const predicate = "tenant_id = $1 and organization_id = $2 and resource_kind = 'forms.submission' and resource_id = $3"

    try {
      await waitForAutosaveWindow()
      const save = await publicAutosave(anonymous, {
        submissionId,
        clientIp,
        accessToken: run.accessToken,
        baseRevisionId: run.revisionId,
        patch: { full_name: 'Submission audit test' },
      })
      expect(save.status()).toBe(200)
      const saved = await readJsonSafe<{ revision: { id: string }; access_token: string }>(save)
      expect(saved?.access_token).toBeTruthy()
      const submit = await publicSubmit(anonymous, {
        submissionId,
        clientIp,
        accessToken: saved!.access_token,
        baseRevisionId: saved!.revision.id,
      })
      expect(submit.status()).toBe(200)

      const reopen = await apiRequest(request, 'POST', `${path}/reopen`, { token, data: {} })
      expect(reopen.status()).toBe(200)
      const assign = await apiRequest(request, 'POST', `${path}/actors`, {
        token, data: { user_id: userId, role: 'admin' },
      })
      expect(assign.status()).toBe(201)
      const assigned = await readJsonSafe<{ actor: { id: string } }>(assign)
      const revoke = await apiRequest(request, 'DELETE', `${path}/actors/${assigned!.actor.id}`, { token })
      expect(revoke.status()).toBe(200)
      await expect(readJsonSafe(revoke)).resolves.toEqual({ ok: true })

      const query = new URLSearchParams({ organizationId, resourceKind: 'forms.submission', resourceId: submissionId, sortDir: 'asc' })
      const audit = await apiRequest(request, 'GET', `/api/audit_logs/audit-logs/actions?${query}`, { token })
      expect(audit.status()).toBe(200)
      const logs = await readJsonSafe<{ items: Array<{ commandId: string; actorUserId: string | null }> }>(audit)
      expect(logs?.items.map((row) => row.commandId)).toEqual([
        'forms.submission.start',
        'forms.submission.save',
        'forms.submission.submit',
        'forms.submission.reopen',
        'forms.submission.assign_actor',
        'forms.submission.revoke_actor',
      ])
      expect(logs?.items.map((row) => row.actorUserId)).toEqual([null, null, null, userId, userId, userId])
    } finally {
      await withClient(async (client) => {
        await client.query(`delete from action_logs where ${predicate}`, scope)
        await client.query('delete from forms_invitation where tenant_id = $1 and organization_id = $2 and submission_id = $3', scope)
        await client.query('delete from forms_form_submission_actor where organization_id = $1 and submission_id = $2', [organizationId, submissionId])
        await client.query('delete from forms_form_submission_revision where organization_id = $1 and submission_id = $2', [organizationId, submissionId])
        await client.query('delete from forms_form_submission where tenant_id = $1 and organization_id = $2 and id = $3', scope)
      })
      await deleteDistributionIfExists(request, token, run.distributionId)
      await deleteFormIfExists(request, token, run.formId)
    }
  })
})
