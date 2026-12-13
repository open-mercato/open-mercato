import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { apiRequestWithSelectedOrg } from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createExportOrganization, createScopedUser, removeFixtures } from './helpers/dataExit'

export const integrationMeta = {
  dependsOnModules: ['data_exit', 'customers', 'auth'],
}

test('TC-DXERASURE-008: enforces mode ACL, org scope, overlap 409, and plan drift 409', async ({
  request,
}) => {
  expect(process.env.DATABASE_URL?.trim()).toBeTruthy()
  const superToken = await getAuthToken(request, 'superadmin')
  const cleanup: Array<() => Promise<unknown>> = []

  try {
    const orgA = await createExportOrganization(request, superToken)
    cleanup.unshift(orgA.remove)
    const orgB = await createExportOrganization(request, superToken)
    cleanup.unshift(orgB.remove)

    // Operator with ONLY subject_anonymize on orgA (no subject_delete, no orgB access)
    const anonOnlyToken = await createScopedUser(
      request,
      superToken,
      orgA,
      ['data_exit.view', 'data_exit.subject_anonymize'],
      cleanup,
    )

    const suffix = randomUUID().replaceAll('-', '').slice(0, 10)
    const personId = (
      await readJsonSafe<{ id?: string }>(
        await apiRequestWithSelectedOrg(request, 'POST', '/api/customers/people', {
          token: superToken,
          selectedOrgId: orgA.id,
          data: { firstName: 'Acl', lastName: 'Test', displayName: `Acl Test ${suffix}`, primaryEmail: `acl.${suffix}@example.com` },
        }),
      )
    )?.id!

    // 1. Missing subject_delete -> 403
    const forbiddenMode = await apiRequest(request, 'POST', '/api/data_exit/subjects/erasure/preview', {
      token: anonOnlyToken,
      data: {
        organizationId: orgA.id,
        mode: 'hard_delete',
        target: { subjects: [{ kind: 'customers:person', id: personId }] },
      },
    })
    expect(forbiddenMode.status()).toBe(403)

    // 2. Wrong org (orgB) -> 403
    const forbiddenOrg = await apiRequest(request, 'POST', '/api/data_exit/subjects/erasure/preview', {
      token: anonOnlyToken,
      data: {
        organizationId: orgB.id,
        mode: 'anonymize',
        target: { subjects: [{ kind: 'customers:person', id: personId }] },
      },
    })
    expect(forbiddenOrg.status()).toBe(403)

    // 3. Stale/invalid planHash -> 409 plan_stale
    const staleSubmit = await apiRequest(request, 'POST', '/api/data_exit/subjects/erasure', {
      token: anonOnlyToken,
      data: {
        organizationId: orgA.id,
        mode: 'anonymize',
        target: { subjects: [{ kind: 'customers:person', id: personId }] },
        planHash: 'v1.invalidtoken.badsig',
        confirmationText: 'ANONYMIZE 1 SUBJECT',
      },
    })
    expect(staleSubmit.status()).toBe(409)

    // 4. Concurrent overlap -> 409 already_in_progress
    const preview = (
      await readJsonSafe<{ planHash: string; confirmationPhrase: string }>(
        await apiRequest(request, 'POST', '/api/data_exit/subjects/erasure/preview', {
          token: anonOnlyToken,
          data: {
            organizationId: orgA.id,
            mode: 'anonymize',
            target: { subjects: [{ kind: 'customers:person', id: personId }] },
          },
        }),
      )
    )!

    const first = await apiRequest(request, 'POST', '/api/data_exit/subjects/erasure', {
      token: anonOnlyToken,
      data: {
        organizationId: orgA.id,
        mode: 'anonymize',
        target: { subjects: [{ kind: 'customers:person', id: personId }] },
        planHash: preview.planHash,
        confirmationText: preview.confirmationPhrase,
      },
    })
    expect(first.status()).toBe(202)
    const { runId } = (await readJsonSafe<{ runId: string }>(first))!
    cleanup.unshift(() =>
      withClient(async (c) => {
        await c.query('delete from data_exit_run_items where run_id = $1', [runId])
        await c.query('delete from data_exit_runs where id = $1', [runId])
      }),
    )

    const overlap = await apiRequest(request, 'POST', '/api/data_exit/subjects/erasure', {
      token: anonOnlyToken,
      data: {
        organizationId: orgA.id,
        mode: 'anonymize',
        target: { subjects: [{ kind: 'customers:person', id: personId }] },
        planHash: preview.planHash,
        confirmationText: preview.confirmationPhrase,
      },
    })
    expect(overlap.status()).toBe(409)
  } finally {
    await removeFixtures(cleanup)
  }
})
