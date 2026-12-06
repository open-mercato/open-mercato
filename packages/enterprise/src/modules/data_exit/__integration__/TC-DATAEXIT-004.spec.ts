import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { attachRequestCost, cleanupRun, createRun, createExportOrganization, createScopedUser, futureIso, removeFixtures } from './helpers/dataExit'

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
