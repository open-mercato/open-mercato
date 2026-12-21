import { NextRequest } from 'next/server'
import { existsSync } from 'node:fs'
import path from 'node:path'

const hasGeneratedFacades = existsSync(path.resolve(__dirname, '../../.mercato/generated/api-route-shards.generated.ts'))

beforeEach(() => {
  jest.resetModules()
  if (hasGeneratedFacades) jest.requireActual('@/.mercato/generated/api-route-shards.generated')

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

  jest.doMock('@/.mercato/generated/api-route-shards.generated', () => ({
    apiRouteFacades: [{
      moduleId: 'probe',
      kind: 'route-file',
      path: '/probe',
      methods: ['GET'],
      load: jest.fn(async () => ({
        GET: () => new Response('protected'),
        metadata: { GET: { requireAuth: true } },
      })),
    }],
  }), { virtual: !hasGeneratedFacades })
})

async function loadHostRoute() {
  const dispatcher = await import('@open-mercato/core/api/dispatcher')
  const registry = await import('@open-mercato/shared/modules/registry')
  const { bootstrap } = await import('@/bootstrap-api')
  const { apiRouteFacades } = await import('@/.mercato/generated/api-route-shards.generated')
  const route = await import('@/app/api/[...slug]/route')
  return { dispatcher, registry, bootstrap, apiRouteFacades, route }
}

it('re-exports the core helpers and the same unreadable-tenant sentinel', async () => {
  const { dispatcher, route } = await loadHostRoute()
  expect(route.checkAuthorization).toBe(dispatcher.checkAuthorization)
  expect(route.extractTenantCandidate).toBe(dispatcher.extractTenantCandidate)
  expect(route.extractTenantCandidates).toBe(dispatcher.extractTenantCandidates)
  expect(route.TENANT_CANDIDATE_UNREADABLE).toBe(dispatcher.TENANT_CANDIDATE_UNREADABLE)
})

it('registers mocked host facades after generated-module resolution and authorizes lazy routes in core', async () => {
  const { registry, bootstrap, apiRouteFacades, route } = await loadHostRoute()
  expect(registry.getApiRouteManifests()).toEqual(apiRouteFacades)
  expect(apiRouteFacades[0].load).not.toHaveBeenCalled()

  const response = await route.GET(new NextRequest('http://localhost/api/probe'), {
    params: Promise.resolve({ slug: ['probe'] }),
  })

  expect(response.status).toBe(401)
  expect(apiRouteFacades[0].load).toHaveBeenCalledTimes(1)
  expect(bootstrap).toHaveBeenCalledTimes(1)
})
