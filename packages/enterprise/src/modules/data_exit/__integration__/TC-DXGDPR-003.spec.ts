import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { apiRequestWithSelectedOrg } from '@open-mercato/core/helpers/integration/authFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  cleanupRun,
  createExportOrganization,
  createRun,
  createScopedUser,
  readRunArchive,
  removeFixtures,
} from './helpers/dataExit'

export const integrationMeta = {
  dependsOnModules: ['data_exit', 'customers', 'auth'],
}

test('TC-DXGDPR-003: user without data_exit.subject_export gets 403; user with subject_export + download (no export_plain) can run and download plain subject export', async ({
  request,
}) => {
  expect(process.env.DATABASE_URL?.trim(), 'The integration runner must provide its database').toBeTruthy()
  const superToken = await getAuthToken(request, 'superadmin')
  const cleanup: Array<() => Promise<unknown>> = []

  try {
    const organization = await createExportOrganization(request, superToken)
    cleanup.unshift(organization.remove)

    const suffix = randomUUID().replaceAll('-', '').slice(0, 10)
    const email = `rbac.gdpr.${suffix}@example.com`

    const personRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/customers/people', {
      token: superToken,
      selectedOrgId: organization.id,
      data: {
        firstName: 'Marek',
        lastName: 'Zielinski',
        displayName: `Marek Zielinski ${suffix}`,
        primaryEmail: email,
      },
    })
    expect(personRes.status()).toBe(201)
    const personBody = await readJsonSafe<{ id?: string; entityId?: string }>(personRes)
    const personId = personBody?.id ?? personBody?.entityId
    expect(personId).toBeTruthy()
    cleanup.unshift(async () => {
      await apiRequestWithSelectedOrg(request, 'DELETE', `/api/customers/people?id=${personId}`, {
        token: superToken,
        selectedOrgId: organization.id,
      }).catch(() => undefined)
    })

    // User A: has data_exit.view ONLY (no data_exit.subject_export)
    const viewerToken = await createScopedUser(request, superToken, organization, ['data_exit.view'], cleanup)

    const kindsDenied = await apiRequest(request, 'GET', '/api/data_exit/subjects/identifier-kinds', {
      token: viewerToken,
    })
    expect(kindsDenied.status()).toBe(403)

    const resolveDenied = await apiRequest(request, 'POST', '/api/data_exit/subjects/resolve', {
      token: viewerToken,
      data: { organizationId: organization.id, identifiers: [{ kind: 'email', value: email }] },
    })
    expect(resolveDenied.status()).toBe(403)

    const estimateDenied = await apiRequest(request, 'POST', '/api/data_exit/subjects/estimate', {
      token: viewerToken,
      data: {
        organizationId: organization.id,
        subjects: [{ kind: 'customers:person', id: personId! }],
      },
    })
    expect(estimateDenied.status()).toBe(403)

    const runDenied = await createRun(request, viewerToken, {
      kind: 'subject',
      organizationId: organization.id,
      subjects: [{ kind: 'customers:person', id: personId! }],
    })
    expect(runDenied.status).toBe(403)

    // User B: has data_exit.view + data_exit.subject_export + data_exit.download (NO data_exit.export_plain)
    const dpoToken = await createScopedUser(
      request,
      superToken,
      organization,
      ['data_exit.view', 'data_exit.subject_export', 'data_exit.download'],
      cleanup,
    )

    // Scope plain export must still be denied without data_exit.export_plain
    const plainScopeDenied = await createRun(request, dpoToken, {
      kind: 'scope',
      mode: 'plain',
      organizationId: organization.id,
      moduleIds: ['customers'],
    })
    expect(plainScopeDenied.status).toBe(403)

    // Subject export is exempt from data_exit.export_plain
    const resolved = await apiRequest(request, 'POST', '/api/data_exit/subjects/resolve', {
      token: dpoToken,
      data: { organizationId: organization.id, identifiers: [{ kind: 'email', value: email }] },
    })
    expect(resolved.status()).toBe(200)

    const created = await createRun(request, dpoToken, {
      kind: 'subject',
      organizationId: organization.id,
      subjects: [{ kind: 'customers:person', id: personId! }],
      identifiers: [{ kind: 'email', value: email }],
      includeFiles: false,
    })
    expect(created.status).toBe(202)
    const runId = created.body?.runId
    expect(runId).toBeTruthy()
    cleanup.unshift(() => cleanupRun(request, superToken, runId!))

    // DPO user can download the sealed plain subject ZIP part without data_exit.export_plain
    const entries = await readRunArchive(request, dpoToken, runId!)
    expect(entries.has('subject.json')).toBe(true)
  } finally {
    await removeFixtures(cleanup)
  }
})
