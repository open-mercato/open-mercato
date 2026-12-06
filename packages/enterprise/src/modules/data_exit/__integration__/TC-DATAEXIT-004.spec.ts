import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createOrganizationFixture, createRoleFixture, deleteOrganizationIfExists, deleteRoleIfExists, setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { deleteGeneralEntityIfExists, expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  attachRequestCost, cleanupRun, createRun, createExportOrganization, createScopedUser, futureIso, readArchiveRows, readRunArchive, removeFixtures,
} from './helpers/dataExit'

test('TC-DATAEXIT-004: an organization exporter is limited to its organization and encrypted exports', async ({ request }, testInfo) => {
  const superToken = await getAuthToken(request, 'superadmin')
  const organization = await createExportOrganization(request, superToken)
  const cleanup: Array<() => Promise<unknown>> = [organization.remove]
  try {
    const foreign = await createExportOrganization(request, superToken)
    cleanup.unshift(foreign.remove)
    const userToken = await createScopedUser(request, superToken, organization,
      ['data_exit.view', 'data_exit.export_organization', 'data_exit.download'],
      cleanup,
    )

    const plain = await createRun(request, userToken, { organizationId: organization.id, mode: 'plain', scheduledFor: futureIso() })
    expect(plain.status).toBe(403)
    expect(plain.body?.code).toBe('plain_forbidden')
    expect((await createRun(request, userToken, { mode: 'encrypted', scheduledFor: futureIso() })).status).toBe(403)

    const createScheduled = async (token: string, organizationId: string) => {
      const response = await createRun(request, token, { organizationId, mode: 'encrypted', scheduledFor: futureIso() })
      const runId = response.body?.runId
      if (runId) cleanup.unshift(() => cleanupRun(request, superToken, runId))
      expect(response.status).toBe(202)
      if (token === userToken) await attachRequestCost(testInfo, response.response, 'create')
      expect(response.body?.status).toBe('scheduled')
      if (!runId) throw new Error('[internal] Expected a data exit run ID')
      return `/api/data_exit/runs/${runId}`
    }

    const ownPath = await createScheduled(userToken, organization.id)
    const foreignPath = await createScheduled(superToken, foreign.id)
    const ownDetail = await apiRequest(request, 'GET', ownPath, { token: userToken })
    expect(ownDetail.status()).toBe(200)
    await attachRequestCost(testInfo, ownDetail, 'detail')
    const list = await apiRequest(request, 'GET', '/api/data_exit/runs?pageSize=10', { token: userToken })
    expect(list.status()).toBe(200)
    await attachRequestCost(testInfo, list, 'list')
    expect((await apiRequest(request, 'GET', foreignPath, { token: userToken })).status()).toBe(404)
    expect((await apiRequest(request, 'GET', `${foreignPath}/parts/1`, { token: userToken })).status()).toBe(404)
    expect((await apiRequest(request, 'POST', `${foreignPath}/resume`, { token: userToken, data: {} })).status()).toBe(404)
    expect((await apiRequest(request, 'POST', `${foreignPath}/cancel`, { token: userToken, data: {} })).status()).toBe(404)
    const detail = await apiRequest(request, 'GET', foreignPath, { token: superToken })
    expect(await detail.json()).toMatchObject({ run: { status: 'scheduled' } })
  } finally {
    await removeFixtures(cleanup)
  }
})

test('TC-DATAEXIT-004: grants for one organization stay with that organization', async ({ request }) => {
  const superToken = await getAuthToken(request, 'superadmin')
  const organization = await createExportOrganization(request, superToken)
  const cleanup: Array<() => Promise<unknown>> = [organization.remove]
  try {
    const otherOrganization = await createExportOrganization(request, superToken)
    cleanup.unshift(otherOrganization.remove)
    const readerRole = await createRoleFixture(request, superToken, {
      name: `qa-data-exit-reader-${randomUUID()}`,
      tenantId: organization.tenantId,
    })
    cleanup.unshift(() => deleteRoleIfExists(request, superToken, readerRole))
    await setRoleAclFeatures(request, superToken, {
      roleId: readerRole, features: ['data_exit.view'], organizations: [otherOrganization.id],
    })
    const userToken = await createScopedUser(request, superToken, organization,
      ['data_exit.view', 'data_exit.export_organization', 'data_exit.export_plain', 'data_exit.download'],
      cleanup, [readerRole],
    )
    const estimate = (organizationId: string) => apiRequest(request, 'POST', '/api/data_exit/estimate', {
      token: userToken, data: { organizationId, moduleIds: ['directory'], includeFiles: false },
    })
    expect((await estimate(organization.id)).status()).toBe(200)
    expect((await estimate(otherOrganization.id)).status()).toBe(403)

    const createScheduled = async (token: string, organizationId: string) => {
      const created = await createRun(request, token, { organizationId, mode: 'plain', scheduledFor: futureIso() })
      if (created.body?.runId) cleanup.unshift(() => cleanupRun(request, superToken, created.body?.runId ?? null))
      return created
    }
    expect((await createScheduled(userToken, organization.id)).status).toBe(202)
    expect((await createScheduled(userToken, otherOrganization.id)).status).toBe(403)
    const otherRun = await createScheduled(superToken, otherOrganization.id)
    expect(otherRun.status).toBe(202)
    const otherRunPath = `/api/data_exit/runs/${expectId(otherRun.body?.runId, 'Expected a data exit run ID')}`
    expect((await apiRequest(request, 'GET', otherRunPath, { token: userToken })).status()).toBe(200)
    expect((await apiRequest(request, 'GET', `${otherRunPath}/parts/1`, { token: userToken })).status()).toBe(403)
    expect((await apiRequest(request, 'POST', `${otherRunPath}/cancel`, { token: userToken, data: {} })).status()).toBe(403)
  } finally {
    await removeFixtures(cleanup)
  }
})

test('TC-DATAEXIT-004: tenant archives require access to archived organizations', async ({ request }) => {
  const superToken = await getAuthToken(request, 'superadmin')
  const createdTenant = await apiRequest(request, 'POST', '/api/directory/tenants', {
    token: superToken, data: { name: `QA Data Exit ${randomUUID()}` },
  })
  expect(createdTenant.status()).toBe(201)
  const tenantId = expectId((await readJsonSafe<{ id?: string }>(createdTenant))?.id, 'Expected a tenant ID')
  const cleanup = [() => deleteGeneralEntityIfExists(request, superToken, '/api/directory/tenants', tenantId)]
  try {
    const activeId = await createOrganizationFixture(request, superToken, { tenantId, name: `Active ${randomUUID()}` })
    cleanup.unshift(() => deleteOrganizationIfExists(request, superToken, activeId))
    const archivedId = await createOrganizationFixture(request, superToken, { tenantId, name: `Archived ${randomUUID()}` })
    cleanup.unshift(() => deleteOrganizationIfExists(request, superToken, archivedId))
    const archived = await apiRequest(request, 'DELETE', '/api/directory/organizations', {
      token: superToken, data: { id: archivedId },
    })
    expect(archived.ok()).toBe(true)
    const userToken = await createScopedUser(request, superToken, { tenantId, id: activeId },
      ['data_exit.view', 'data_exit.export_organization', 'data_exit.export_tenant', 'data_exit.download'], cleanup,
    )
    const created = await createRun(request, superToken, { tenantId, includeFiles: false, moduleIds: ['directory'] })
    if (created.body?.runId) cleanup.unshift(() => cleanupRun(request, superToken, created.body?.runId ?? null))
    expect(created.status).toBe(202)
    const runId = expectId(created.body?.runId, 'Expected a tenant data exit run ID')
    const archive = await readRunArchive(request, superToken, runId)
    expect(readArchiveRows(archive, 'directory')).toContainEqual(expect.objectContaining({ id: archivedId }))

    const options = await apiRequest(request, 'GET', '/api/data_exit/options', { token: userToken })
    expect(options.status()).toBe(200)
    expect(await options.json()).toMatchObject({
      organizations: [{ id: activeId }],
      capabilities: { exportTenant: false },
    })
    const list = await apiRequest(request, 'GET', '/api/data_exit/runs', { token: userToken })
    expect(list.status()).toBe(200)
    expect(await list.json()).toMatchObject({ items: [], total: 0 })
    const runPath = `/api/data_exit/runs/${runId}`
    expect((await apiRequest(request, 'GET', runPath, { token: userToken })).status()).toBe(404)
    expect((await apiRequest(request, 'GET', `${runPath}/parts/1`, { token: userToken })).status()).toBe(404)
  } finally {
    await removeFixtures(cleanup)
  }
})
