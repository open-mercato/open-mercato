import { NextRequest } from 'next/server'
import type { ApiRouteManifestEntry } from '@open-mercato/shared/modules/registry'

beforeEach(() => {
  jest.resetModules()

  jest.doMock('@/bootstrap-api', () => ({
    bootstrap: jest.fn(() => {
      const { setGlobalEventBus } = jest.requireActual<typeof import('@open-mercato/shared/modules/events')>(
        '@open-mercato/shared/modules/events',
      )
      const { registerApiRouteManifests } = jest.requireActual<typeof import('@open-mercato/shared/modules/registry')>(
        '@open-mercato/shared/modules/registry',
      )
      setGlobalEventBus({ emit: async () => {} })
      registerApiRouteManifests([{
        moduleId: 'worker-probe',
        kind: 'route-file',
        path: '/worker-probe',
        methods: ['GET'],
        load: jest.fn(async () => ({})),
      }])
    }),
  }))
})

async function loadHostRoute() {
  const dispatcher = await import('@open-mercato/core/api/dispatcher')
  const { bootstrap } = await import('@/bootstrap-api')
  const route = await import('@/app/api/[...slug]/route')
  return { dispatcher, bootstrap, route }
}

it('re-exports the core helpers and the same unreadable-tenant sentinel', async () => {
  const { dispatcher, route } = await loadHostRoute()
  expect(route.checkAuthorization).toBe(dispatcher.checkAuthorization)
  expect(route.extractTenantCandidate).toBe(dispatcher.extractTenantCandidate)
  expect(route.extractTenantCandidates).toBe(dispatcher.extractTenantCandidates)
  expect(route.TENANT_CANDIDATE_UNREADABLE).toBe(dispatcher.TENANT_CANDIDATE_UNREADABLE)
})

it('registers host facades after bootstrap and authorizes lazily loaded routes in core', async () => {
  const { apiRouteFacades } = await import('@/.mercato/generated/api-route-shards.generated')
  const registry = await import('@open-mercato/shared/modules/registry')
  const load = jest.fn(async () => ({
    GET: () => new Response('protected'),
    metadata: { GET: { requireAuth: true } },
  }))
  const probe: ApiRouteManifestEntry = {
    moduleId: 'probe',
    kind: 'route-file',
    path: '/probe',
    methods: ['GET'],
    load,
  }
  const probeIndex = apiRouteFacades.length
  apiRouteFacades.push(probe)

  try {
    const { bootstrap, route } = await loadHostRoute()
    expect(registry.getApiRouteManifests()).toEqual(registry.sortRoutesBySpecificity(apiRouteFacades))
    expect(load).not.toHaveBeenCalled()

    const response = await route.GET(new NextRequest('http://localhost/api/probe'), {
      params: Promise.resolve({ slug: ['probe'] }),
    })

    expect(response.status).toBe(401)
    expect(load).toHaveBeenCalledTimes(1)
    expect(bootstrap).toHaveBeenCalledTimes(1)
  } finally {
    apiRouteFacades.splice(probeIndex, 1)
    registry.registerApiRouteManifests([])
  }
})
