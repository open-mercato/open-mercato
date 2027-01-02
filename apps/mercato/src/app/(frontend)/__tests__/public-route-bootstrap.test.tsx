/**
 * A frontend page with no auth gate is loaded and rendered by the catch-all without the page
 * itself building a request container, but its server component may call
 * `createRequestContainer()`, which throws until the process has been bootstrapped. The catch-all
 * must therefore bootstrap before `route.load()` on every path, not only where it resolves
 * services itself; otherwise the process's first request to such a page fails and later ones
 * work once any API route has bootstrapped the process (same gap as `/start`, #5817).
 */
import React from 'react'

const mockCallOrder: string[] = []

jest.mock('@/.mercato/generated/frontend-routes.generated', () => ({
  frontendRoutes: [],
}), { virtual: true })

jest.mock('@/.mercato/generated/frontend-middleware.generated', () => ({
  frontendMiddlewareEntries: [],
}), { virtual: true })

jest.mock('@/bootstrap', () => ({
  bootstrap: jest.fn(() => {
    mockCallOrder.push('bootstrap')
  }),
  isBootstrapped: jest.fn(() => true),
}))

const mockRouteLoad = jest.fn(async () => {
  mockCallOrder.push('load')
  return () => <div data-testid="public-page" />
})
let mockRouteMeta: Record<string, unknown> = {}

jest.mock('@open-mercato/shared/modules/registry', () => ({
  findRouteManifestMatch: jest.fn(() => ({
    route: { ...mockRouteMeta, load: mockRouteLoad },
    params: {},
  })),
  getFrontendRouteManifests: jest.fn(() => []),
  registerFrontendRouteManifests: jest.fn(),
}))

jest.mock('next/navigation', () => ({
  redirect: (href?: string) => {
    throw new Error('REDIRECT ' + href)
  },
  notFound: () => {
    throw new Error('NOT_FOUND')
  },
}))

const mockGetAuthFromCookies = jest.fn()
jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromCookies: (...args: unknown[]) => mockGetAuthFromCookies(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    t: (_key: string, fallback: string) => fallback,
    translate: (_key: string, fallback: string) => fallback,
  }),
}))

jest.mock('@open-mercato/ui/backend/detail', () => ({
  AccessDeniedMessage: () => null,
}))

jest.mock('next/link', () => (props: any) => <a href={props.href}>{props.children}</a>)

jest.mock('@open-mercato/core/modules/directory/data/entities', () => ({
  Organization: class Organization {},
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => {
    throw new Error('createRequestContainer should not be needed for this route')
  }),
}))

import SiteCatchAll from '../[...slug]/page'

describe('frontend catch-all bootstrap', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockCallOrder.length = 0
    mockGetAuthFromCookies.mockResolvedValue({ sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1', roles: [] })
  })

  it.each([
    ['a public route', {}],
    ['a staff route without feature checks', { requireAuth: true }],
  ])('bootstraps the process before loading %s', async (_label, routeMeta) => {
    mockRouteMeta = routeMeta

    await SiteCatchAll({ params: Promise.resolve({ slug: ['public', 'page'] }) })

    expect(mockCallOrder).toEqual(['bootstrap', 'load'])
  })
})
