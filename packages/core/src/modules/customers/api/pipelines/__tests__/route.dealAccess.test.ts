/** @jest-environment node */

import { hasAllFeatures } from '@open-mercato/shared/lib/auth/featureMatch'

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const userId = '33333333-3333-4333-8333-333333333333'

const DEALS_ONLY = ['customers.deals.view', 'customers.deals.manage', 'reports.view']

let granted: string[] = []
const userHasAllFeaturesMock = jest.fn(async (_userId: string, required: string[]) => hasAllFeatures(required, granted))
const resolveFeatureCheckContextMock = jest.fn(async (_input: Record<string, unknown>) => ({
  organizationId,
  scope: { selectedId: organizationId, filterIds: [organizationId], allowedIds: null, tenantId },
  allowedOrganizationIds: null,
}))
const em = { find: jest.fn(async () => []) }

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    resolve: (token: string) => {
      if (token === 'rbacService') return { userHasAllFeatures: userHasAllFeaturesMock }
      if (token === 'em') return em
      throw new Error(`Unexpected container resolve: ${token}`)
    },
  })),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(async () => ({ sub: userId, tenantId, orgId: organizationId })),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveFeatureCheckContext: (input: Record<string, unknown>) => resolveFeatureCheckContextMock(input),
  resolveOrganizationScopeForRequest: jest.fn(async () => ({
    selectedId: organizationId,
    filterIds: [organizationId],
    allowedIds: null,
    tenantId,
  })),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  })),
}))

import { GET as getPipelines, metadata as pipelinesMetadata } from '../route'
import { GET as getPipelineStages, metadata as pipelineStagesMetadata } from '../../pipeline-stages/route'

const pipelinesRequest = () => getPipelines(new Request('http://localhost/api/customers/pipelines'))
const stagesRequest = () =>
  getPipelineStages(new Request('http://localhost/api/customers/pipeline-stages?pipelineId=44444444-4444-4444-8444-444444444444'))

describe('customers pipelines and pipeline stages read access (any-of guard)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    granted = []
  })

  it('lets a deals-only user list pipelines and pipeline stages', async () => {
    granted = DEALS_ONLY
    const pipelines = await pipelinesRequest()
    expect(pipelines.status).toBe(200)
    expect(await pipelines.json()).toMatchObject({ items: [] })
    const stages = await stagesRequest()
    expect(stages.status).toBe(200)
    expect(await stages.json()).toMatchObject({ items: [] })
    expect(resolveFeatureCheckContextMock).toHaveBeenCalledWith(
      expect.objectContaining({ requiredFeatures: ['customers.deals.view'] }),
    )
  })

  it('keeps `customers.pipelines.view` as enough', async () => {
    granted = ['customers.pipelines.view']
    expect((await pipelinesRequest()).status).toBe(200)
    expect((await stagesRequest()).status).toBe(200)
  })

  it('refuses a user with neither feature and reports the primary requirement', async () => {
    granted = ['reports.view', 'customers.people.view']
    for (const response of [await pipelinesRequest(), await stagesRequest()]) {
      expect(response.status).toBe(403)
      expect(await response.json()).toEqual({ error: 'Forbidden', requiredFeatures: ['customers.pipelines.view'] })
    }
    expect(em.find).not.toHaveBeenCalled()
  })

  it('leaves writes unchanged: they still need `customers.pipelines.manage`', () => {
    for (const metadata of [pipelinesMetadata, pipelineStagesMetadata]) {
      expect(metadata.GET).toEqual({ requireAuth: true })
      for (const method of ['POST', 'PUT', 'DELETE'] as const) {
        expect(metadata[method]).toEqual({ requireAuth: true, requireFeatures: ['customers.pipelines.manage'] })
      }
    }
  })
})
