jest.mock('@/.mercato/generated/frontend-routes.generated', () => ({
  frontendRoutes: [],
}), { virtual: true })

jest.mock('@/.mercato/generated/frontend-middleware.generated', () => ({
  frontendMiddlewareEntries: [],
}), { virtual: true })

jest.mock('@/bootstrap', () => ({
  bootstrap: jest.fn(),
  isBootstrapped: jest.fn(() => true),
}))

type MockRoute = {
  title?: string
  titleKey?: string
  requireAuth?: boolean
  requireCustomerAuth?: boolean
  requireRoles?: string[]
  requireFeatures?: string[]
  requireCustomerFeatures?: string[]
  load: () => Promise<unknown>
  loadMetadata?: () => Promise<unknown>
}

const mockMatch: { current: { route: MockRoute; params: Record<string, string> } | null } = { current: null }

jest.mock('@open-mercato/shared/modules/registry', () => ({
  findRouteManifestMatch: jest.fn(() => mockMatch.current),
  getFrontendRouteManifests: jest.fn(() => []),
  registerFrontendRouteManifests: jest.fn(),
}))

jest.mock('next/headers', () => ({
  headers: jest.fn(),
  cookies: jest.fn(),
}))

jest.mock('next/navigation', () => ({
  redirect: jest.fn(),
  notFound: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromCookies: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    t: (_key: string, fallback: string) => fallback,
    translate: (_key: string, fallback: string) => fallback,
  }),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(),
}))

jest.mock('@open-mercato/core/modules/directory/lib/resolvePortalOrganization', () => ({
  resolvePortalOrganization: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/detail', () => ({
  AccessDeniedMessage: () => null,
}))

jest.mock('next/link', () => () => null)

import type { ResolvingMetadata } from 'next'
import { generateMetadata } from '../[...slug]/page'

const parent = Promise.resolve({}) as unknown as ResolvingMetadata
const load = jest.fn(async () => () => null)

function callGenerateMetadata(slug: string[], searchParams?: Record<string, string>) {
  return generateMetadata(
    {
      params: Promise.resolve({ slug }),
      searchParams: searchParams ? Promise.resolve(searchParams) : undefined,
    },
    parent,
  )
}

describe('frontend catch-all generateMetadata', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockMatch.current = null
  })

  it('returns empty metadata when no route matches', async () => {
    await expect(callGenerateMetadata(['missing'])).resolves.toEqual({})
  })

  it('keeps the static route title when the page exports no generateMetadata', async () => {
    mockMatch.current = { route: { title: 'Blog', load }, params: { id: '1' } }

    await expect(callGenerateMetadata(['blog', '1'])).resolves.toEqual({ title: 'Blog' })
  })

  it('merges the page generateMetadata result over the static title for public routes', async () => {
    const pageGenerateMetadata = jest.fn(async () => ({
      title: 'Overridden Blog Post',
      description: 'Post 1',
    }))
    mockMatch.current = {
      route: { title: 'Blog', load, loadMetadata: async () => pageGenerateMetadata },
      params: { id: '1' },
    }

    const metadata = await callGenerateMetadata(['blog', '1'], { ref: 'home' })

    expect(metadata).toEqual({ title: 'Overridden Blog Post', description: 'Post 1' })
    expect(pageGenerateMetadata).toHaveBeenCalledTimes(1)
    const [input, parentArg] = pageGenerateMetadata.mock.calls[0] as unknown as [
      { params: Record<string, string>; searchParams?: Promise<Record<string, string>> },
      unknown,
    ]
    expect(input.params).toEqual({ id: '1' })
    await expect(input.searchParams).resolves.toEqual({ ref: 'home' })
    expect(parentArg).toBe(parent)
    expect(load).not.toHaveBeenCalled()
  })

  it('keeps static fields the page metadata does not override', async () => {
    mockMatch.current = {
      route: { title: 'Blog', load, loadMetadata: async () => async () => ({ description: 'Only description' }) },
      params: {},
    }

    await expect(callGenerateMetadata(['blog'])).resolves.toEqual({ title: 'Blog', description: 'Only description' })
  })

  it('ignores a non-object page generateMetadata result', async () => {
    mockMatch.current = {
      route: { title: 'Blog', load, loadMetadata: async () => async () => null },
      params: {},
    }

    await expect(callGenerateMetadata(['blog'])).resolves.toEqual({ title: 'Blog' })
  })

  it.each([
    ['requireAuth', { requireAuth: true }],
    ['requireCustomerAuth', { requireCustomerAuth: true }],
    ['requireRoles', { requireRoles: ['admin'] }],
    ['requireFeatures', { requireFeatures: ['example.view'] }],
    ['requireCustomerFeatures', { requireCustomerFeatures: ['portal.view'] }],
  ])('does not run page generateMetadata for %s routes', async (_label, guard) => {
    const loadMetadata = jest.fn(async () => async () => ({ title: 'Secret record' }))
    mockMatch.current = {
      route: { title: 'Account', load, loadMetadata, ...guard },
      params: {},
    }

    await expect(callGenerateMetadata(['account'])).resolves.toEqual({ title: 'Account' })
    expect(loadMetadata).not.toHaveBeenCalled()
  })
})
