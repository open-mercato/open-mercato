jest.mock('@/bootstrap-api', () => ({
  bootstrap: jest.fn(() => {
    const { setGlobalEventBus } = jest.requireActual('@open-mercato/shared/modules/events')
    const { registerApiRouteManifests } = jest.requireActual('@open-mercato/shared/modules/registry')
    setGlobalEventBus({ emit: async () => {} })
    registerApiRouteManifests([])
  }),
}))

jest.mock('@/.mercato/generated/api-route-shards.generated', () => ({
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
}), { virtual: true })

import { NextRequest } from 'next/server'
import * as dispatcher from '@open-mercato/core/api/dispatcher'
import { getApiRouteManifests } from '@open-mercato/shared/modules/registry'
import { bootstrap } from '@/bootstrap-api'
import { apiRouteFacades } from '@/.mercato/generated/api-route-shards.generated'
import * as route from '@/app/api/[...slug]/route'

it('re-exports the core helpers and the same unreadable-tenant sentinel', () => {
  expect(route.checkAuthorization).toBe(dispatcher.checkAuthorization)
  expect(route.extractTenantCandidate).toBe(dispatcher.extractTenantCandidate)
  expect(route.extractTenantCandidates).toBe(dispatcher.extractTenantCandidates)
  expect(route.TENANT_CANDIDATE_UNREADABLE).toBe(dispatcher.TENANT_CANDIDATE_UNREADABLE)
})

it('registers host facades after bootstrap and authorizes lazily loaded routes in core', async () => {
  expect(getApiRouteManifests()).toEqual(apiRouteFacades)
  expect(apiRouteFacades[0].load).not.toHaveBeenCalled()

  const response = await route.GET(new NextRequest('http://localhost/api/probe'), {
    params: Promise.resolve({ slug: ['probe'] }),
  })

  expect(response.status).toBe(401)
  expect(apiRouteFacades[0].load).toHaveBeenCalledTimes(1)
  expect(bootstrap).toHaveBeenCalledTimes(1)
})
