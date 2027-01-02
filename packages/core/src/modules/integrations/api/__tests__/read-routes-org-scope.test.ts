/** @jest-environment node */

import { CrudHttpError, forbidden } from '@open-mercato/shared/lib/crud/errors'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveAuthorizedOrganizationIdForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { runApiInterceptorsAfter, runApiInterceptorsBefore } from '@open-mercato/shared/lib/crud/interceptor-runner'
import { applyResponseEnrichers, applyResponseEnricherToRecord } from '@open-mercato/shared/lib/crud/enricher-runner'
import {
  getAllBundles,
  getAllIntegrations,
  getBundle,
  getBundleIntegrations,
  getIntegration,
} from '@open-mercato/shared/modules/integrations/types'
import { GET as listGet } from '../route'
import { GET as detailGet } from '../[id]/route'
import { GET as logsGet } from '../logs/route'

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveAuthorizedOrganizationIdForRequest: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/crud/interceptor-runner', () => ({
  runApiInterceptorsBefore: jest.fn(),
  runApiInterceptorsAfter: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/crud/enricher-runner', () => ({
  applyResponseEnrichers: jest.fn(),
  applyResponseEnricherToRecord: jest.fn(),
}))

jest.mock('@open-mercato/shared/modules/integrations/types', () => ({
  ...jest.requireActual('@open-mercato/shared/modules/integrations/types'),
  getAllIntegrations: jest.fn(),
  getAllBundles: jest.fn(),
  getIntegration: jest.fn(),
  getBundle: jest.fn(),
  getBundleIntegrations: jest.fn(),
}))

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const HOME_ORG_ID = '22222222-2222-4222-8222-222222222222'
const AUTHORIZED_ORG_ID = '33333333-3333-4333-8333-333333333333'
const USER_ID = '44444444-4444-4444-8444-444444444444'

const INTEGRATION = {
  id: 'gateway_stripe',
  title: 'Stripe',
  credentials: { fields: [] },
}

describe('integrations read routes authorized organization scope', () => {
  const credentialsResolve = jest.fn()
  const credentialsResolveUpdatedAt = jest.fn()
  const resolveState = jest.fn()
  const aggregateAnalytics = jest.fn()
  const queryLogs = jest.fn()
  const readGrantStatus = jest.fn()
  const em = { name: 'mock-em' }

  const mockContainer = {
    resolve: jest.fn((key: string) => {
      if (key === 'em') return em
      if (key === 'integrationCredentialsService') {
        return { resolve: credentialsResolve, resolveUpdatedAt: credentialsResolveUpdatedAt }
      }
      if (key === 'integrationStateService') return { resolveState }
      if (key === 'integrationLogService') return { aggregateAnalytics, query: queryLogs }
      if (key === 'integrationOAuthGrantService') return { readGrantStatus }
      throw new Error(`Unexpected resolve(${key})`)
    }),
  }

  beforeEach(() => {
    jest.clearAllMocks()
    ;(getAuthFromRequest as jest.Mock).mockResolvedValue({
      sub: USER_ID,
      tenantId: TENANT_ID,
      orgId: HOME_ORG_ID,
      features: ['integrations.view', 'integrations.manage'],
    })
    ;(createRequestContainer as jest.Mock).mockResolvedValue(mockContainer)
    ;(resolveAuthorizedOrganizationIdForRequest as jest.Mock).mockResolvedValue(AUTHORIZED_ORG_ID)
    ;(getAllIntegrations as jest.Mock).mockReturnValue([INTEGRATION])
    ;(getAllBundles as jest.Mock).mockReturnValue([])
    ;(getIntegration as jest.Mock).mockReturnValue(INTEGRATION)
    ;(getBundle as jest.Mock).mockReturnValue(undefined)
    ;(getBundleIntegrations as jest.Mock).mockReturnValue([])

    credentialsResolve.mockResolvedValue(null)
    credentialsResolveUpdatedAt.mockResolvedValue(null)
    resolveState.mockResolvedValue({
      isEnabled: true,
      apiVersion: null,
      reauthRequired: false,
      lastHealthStatus: null,
      lastHealthCheckedAt: null,
      lastHealthLatencyMs: null,
      enabledAt: null,
      updatedAt: null,
    })
    aggregateAnalytics.mockResolvedValue(new Map())
    queryLogs.mockResolvedValue({
      items: [
        {
          id: 'log-1',
          integrationId: INTEGRATION.id,
          runId: null,
          scopeEntityType: null,
          scopeEntityId: null,
          level: 'info',
          message: 'ok',
          code: null,
          payload: null,
          createdAt: new Date('2026-10-01T00:00:00.000Z'),
        },
      ],
      total: 1,
    })
    readGrantStatus.mockResolvedValue(null)

    ;(runApiInterceptorsBefore as jest.Mock).mockImplementation(async ({ request }) => ({
      ok: true,
      request,
      metadataByInterceptor: {},
    }))
    ;(runApiInterceptorsAfter as jest.Mock).mockResolvedValue({
      ok: true,
      statusCode: 200,
      headers: {},
      body: {},
    })
    ;(applyResponseEnrichers as jest.Mock).mockImplementation(async (items) => ({
      items,
      _meta: { enrichedBy: [] },
    }))
    ;(applyResponseEnricherToRecord as jest.Mock).mockImplementation(async (record) => ({
      record,
      _meta: { enrichedBy: [] },
    }))
  })

  it('GET /api/integrations threads authorized organizationId (not home auth.orgId) to services, interceptors, and enrichers', async () => {
    const response = await listGet(new Request('http://localhost/api/integrations'))
    expect(response.status).toBe(200)

    const expectedScope = { organizationId: AUTHORIZED_ORG_ID, tenantId: TENANT_ID }
    expect(credentialsResolve).toHaveBeenCalledWith(INTEGRATION.id, expectedScope)
    expect(resolveState).toHaveBeenCalledWith(INTEGRATION.id, expectedScope)
    expect(aggregateAnalytics).toHaveBeenCalledWith([INTEGRATION.id], expectedScope, 30)
    expect(runApiInterceptorsBefore).toHaveBeenCalledWith(expect.objectContaining({
      context: expect.objectContaining(expectedScope),
    }))
    expect(runApiInterceptorsAfter).toHaveBeenCalledWith(expect.objectContaining({
      context: expect.objectContaining(expectedScope),
    }))
    expect(applyResponseEnrichers).toHaveBeenCalledWith(
      expect.any(Array),
      'integrations.integration',
      expect.objectContaining(expectedScope),
    )
  })

  it('GET /api/integrations/:id threads authorized organizationId (not home auth.orgId) to services, interceptors, and enrichers', async () => {
    const response = await detailGet(
      new Request(`http://localhost/api/integrations/${INTEGRATION.id}`),
      { params: { id: INTEGRATION.id } },
    )
    expect(response.status).toBe(200)

    const expectedScope = { organizationId: AUTHORIZED_ORG_ID, tenantId: TENANT_ID }
    expect(credentialsResolve).toHaveBeenCalledWith(INTEGRATION.id, expectedScope)
    expect(resolveState).toHaveBeenCalledWith(INTEGRATION.id, expectedScope)
    expect(readGrantStatus).toHaveBeenCalledWith(INTEGRATION.id, expectedScope)
    expect(runApiInterceptorsBefore).toHaveBeenCalledWith(expect.objectContaining({
      context: expect.objectContaining(expectedScope),
    }))
    expect(runApiInterceptorsAfter).toHaveBeenCalledWith(expect.objectContaining({
      context: expect.objectContaining(expectedScope),
    }))
    expect(applyResponseEnricherToRecord).toHaveBeenCalledWith(
      expect.objectContaining({ id: INTEGRATION.id }),
      'integrations.integration',
      expect.objectContaining(expectedScope),
    )
  })

  it('GET /api/integrations/logs threads authorized organizationId (not home auth.orgId) to logService, interceptors, and enrichers', async () => {
    const response = await logsGet(new Request('http://localhost/api/integrations/logs'))
    expect(response.status).toBe(200)

    const expectedScope = { organizationId: AUTHORIZED_ORG_ID, tenantId: TENANT_ID }
    expect(queryLogs).toHaveBeenCalledWith(expect.any(Object), expectedScope)
    expect(runApiInterceptorsBefore).toHaveBeenCalledWith(expect.objectContaining({
      context: expect.objectContaining(expectedScope),
    }))
    expect(runApiInterceptorsAfter).toHaveBeenCalledWith(expect.objectContaining({
      context: expect.objectContaining(expectedScope),
    }))
    expect(applyResponseEnrichers).toHaveBeenCalledWith(
      expect.any(Array),
      'integrations.log',
      expect.objectContaining(expectedScope),
    )
  })

  it.each([
    ['GET /api/integrations', () => listGet(new Request('http://localhost/api/integrations'))],
    ['GET /api/integrations/:id', () => detailGet(new Request(`http://localhost/api/integrations/${INTEGRATION.id}`), { params: { id: INTEGRATION.id } })],
    ['GET /api/integrations/logs', () => logsGet(new Request('http://localhost/api/integrations/logs'))],
  ])('%s fails closed with 400 organization_scope_required when authorized organization cannot be resolved', async (_label, invoke) => {
    ;(resolveAuthorizedOrganizationIdForRequest as jest.Mock).mockResolvedValue(null)

    const response = await invoke()
    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toMatchObject({ code: 'organization_scope_required' })
    expect(runApiInterceptorsBefore).not.toHaveBeenCalled()
    expect(runApiInterceptorsAfter).not.toHaveBeenCalled()
    expect(applyResponseEnrichers).not.toHaveBeenCalled()
    expect(applyResponseEnricherToRecord).not.toHaveBeenCalled()
  })

  it.each([
    ['GET /api/integrations', () => listGet(new Request('http://localhost/api/integrations'))],
    ['GET /api/integrations/:id', () => detailGet(new Request(`http://localhost/api/integrations/${INTEGRATION.id}`), { params: { id: INTEGRATION.id } })],
    ['GET /api/integrations/logs', () => logsGet(new Request('http://localhost/api/integrations/logs'))],
  ])('%s propagates 403 and 422 scope rejections without invoking interceptors or enrichers', async (_label, invoke) => {
    ;(resolveAuthorizedOrganizationIdForRequest as jest.Mock).mockRejectedValueOnce(forbidden())
    await expect(invoke()).rejects.toMatchObject({ status: 403 })

    ;(resolveAuthorizedOrganizationIdForRequest as jest.Mock).mockRejectedValueOnce(
      new CrudHttpError(422, { error: 'Invalid selection', code: 'organization_selection_invalid' }),
    )
    await expect(invoke()).rejects.toMatchObject({ status: 422, body: { code: 'organization_selection_invalid' } })

    expect(runApiInterceptorsBefore).not.toHaveBeenCalled()
    expect(runApiInterceptorsAfter).not.toHaveBeenCalled()
    expect(applyResponseEnrichers).not.toHaveBeenCalled()
    expect(applyResponseEnricherToRecord).not.toHaveBeenCalled()
  })
})
