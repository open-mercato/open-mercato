import type { Module, FrontendRouteManifestEntry, ApiRouteManifestEntry } from '../registry'
import {
  createLazyModuleSubscriber,
  createLazyModuleWorker,
  createLazyModuleWorkerConcurrencyResolver,
  registerCliModules,
  getCliModules,
  getDefaultEncryptionMaps,
  hasCliModules,
  findFrontendMatch,
  findBackendMatch,
  findApi,
  matchRoutePattern,
  findRouteManifestMatch,
  findApiRouteManifestMatch,
  sortRoutesBySpecificity,
  registerFrontendRouteManifests,
  getFrontendRouteManifests,
  resolvePageRouteMetadata,
} from '../registry'
import { resolveDeclaredPageRouteMetadata } from '../pageRouteMetadata'
import {
  getMatchedApiRoutePath,
  resolveApiInterceptorRoutePath,
} from '../../lib/modules/api-route-identity'

describe('CLI Modules Registry', () => {
  // Clear the registry before each test
  beforeEach(() => {
    registerCliModules([])
  })

  afterEach(() => {
    registerCliModules([])
  })

  describe('registerCliModules', () => {
    it('should register modules', () => {
      const modules: Module[] = [
        { id: 'module-a' },
        { id: 'module-b' },
      ]

      registerCliModules(modules)

      expect(getCliModules()).toEqual(modules)
    })

    it('should overwrite previously registered modules', () => {
      const modules1: Module[] = [{ id: 'module-a' }]
      const modules2: Module[] = [{ id: 'module-b' }, { id: 'module-c' }]

      registerCliModules(modules1)
      expect(getCliModules().length).toBe(1)

      registerCliModules(modules2)
      expect(getCliModules().length).toBe(2)
      expect(getCliModules().map(m => m.id)).toEqual(['module-b', 'module-c'])
    })
  })

  describe('getCliModules', () => {
    it('should return empty array when no modules registered', () => {
      expect(getCliModules()).toEqual([])
    })

    it('should return registered modules', () => {
      const modules: Module[] = [
        { id: 'test-module', info: { name: 'Test Module' } },
      ]

      registerCliModules(modules)

      const result = getCliModules()
      expect(result.length).toBe(1)
      expect(result[0].id).toBe('test-module')
      expect(result[0].info?.name).toBe('Test Module')
    })
  })

  describe('hasCliModules', () => {
    it('should return false when no modules registered', () => {
      expect(hasCliModules()).toBe(false)
    })

    it('should return false for empty array', () => {
      registerCliModules([])
      expect(hasCliModules()).toBe(false)
    })

    it('should return true when modules are registered', () => {
      registerCliModules([{ id: 'some-module' }])
      expect(hasCliModules()).toBe(true)
    })
  })

  describe('getDefaultEncryptionMaps', () => {
    it('collects per-module encryption maps', () => {
      const maps = getDefaultEncryptionMaps([
        {
          id: 'auth',
          defaultEncryptionMaps: [
            {
              entityId: 'auth:user',
              keyScope: 'system',
              fields: [{ field: 'email', hashField: 'email_hash' }],
            },
          ],
        },
        {
          id: 'customers',
          defaultEncryptionMaps: [
            { entityId: 'customers:customer_comment', fields: [{ field: 'body' }] },
          ],
        },
      ])

      expect(maps).toEqual([
        {
          entityId: 'auth:user',
          keyScope: 'system',
          fields: [{ field: 'email', hashField: 'email_hash' }],
        },
        { entityId: 'customers:customer_comment', fields: [{ field: 'body', hashField: null }] },
      ])
    })

    it('throws on duplicate entity registrations', () => {
      expect(() => getDefaultEncryptionMaps([
        {
          id: 'module-a',
          defaultEncryptionMaps: [{ entityId: 'auth:user', fields: [{ field: 'email' }] }],
        },
        {
          id: 'module-b',
          defaultEncryptionMaps: [{ entityId: 'auth:user', fields: [{ field: 'email_hash' }] }],
        },
      ])).toThrow('Duplicate default encryption map')
    })
  })

  describe('findFrontendMatch', () => {
    it('should match simple routes', () => {
      const modules: Module[] = [
        {
          id: 'test',
          frontendRoutes: [
            {
              pattern: '/dashboard',
              Component: () => null,
            },
          ],
        },
      ]

      const result = findFrontendMatch(modules, '/dashboard')
      expect(result).toBeDefined()
      expect(result?.params).toEqual({})
    })

    it('should match dynamic routes', () => {
      const modules: Module[] = [
        {
          id: 'test',
          frontendRoutes: [
            {
              pattern: '/users/[id]',
              Component: () => null,
            },
          ],
        },
      ]

      const result = findFrontendMatch(modules, '/users/123')
      expect(result).toBeDefined()
      expect(result?.params).toEqual({ id: '123' })
    })

    it('should match catch-all routes', () => {
      const modules: Module[] = [
        {
          id: 'test',
          frontendRoutes: [
            {
              pattern: '/docs/[...slug]',
              Component: () => null,
            },
          ],
        },
      ]

      const result = findFrontendMatch(modules, '/docs/api/getting-started')
      expect(result).toBeDefined()
      expect(result?.params).toEqual({ slug: ['api', 'getting-started'] })
    })

    it('should return undefined for non-matching routes', () => {
      const modules: Module[] = [
        {
          id: 'test',
          frontendRoutes: [
            {
              pattern: '/dashboard',
              Component: () => null,
            },
          ],
        },
      ]

      const result = findFrontendMatch(modules, '/settings')
      expect(result).toBeUndefined()
    })

    it('should match static segments case-insensitively (issue #1559)', () => {
      const modules: Module[] = [
        {
          id: 'auth',
          frontendRoutes: [
            {
              pattern: '/login',
              Component: () => null,
            },
          ],
        },
      ]

      expect(findFrontendMatch(modules, '/lOgin')).toBeDefined()
      expect(findFrontendMatch(modules, '/LOGIN')).toBeDefined()
      expect(findFrontendMatch(modules, '/Login')).toBeDefined()
    })

    it('should preserve dynamic param case', () => {
      const modules: Module[] = [
        {
          id: 'test',
          frontendRoutes: [
            {
              pattern: '/users/[id]',
              Component: () => null,
            },
          ],
        },
      ]

      const result = findFrontendMatch(modules, '/Users/JohnSmith')
      expect(result).toBeDefined()
      expect(result?.params).toEqual({ id: 'JohnSmith' })
    })
  })

  describe('matchRoutePattern', () => {
    it('matches multi-segment static patterns case-insensitively', () => {
      expect(matchRoutePattern('/backend/customers/people', '/Backend/Customers/PEOPLE')).toEqual({})
    })

    it('matches mixed static + dynamic patterns and preserves dynamic case', () => {
      expect(matchRoutePattern('/users/[id]/edit', '/USERS/AbC123/Edit')).toEqual({ id: 'AbC123' })
    })

    it('preserves catch-all segment case', () => {
      expect(matchRoutePattern('/docs/[...slug]', '/Docs/API/Getting-Started')).toEqual({
        slug: ['API', 'Getting-Started'],
      })
    })

    it('returns undefined when static segments do not match even case-insensitively', () => {
      expect(matchRoutePattern('/login', '/sign-in')).toBeUndefined()
    })

    it('captures all trailing segments after a static prefix for catch-all (issue #3622)', () => {
      expect(matchRoutePattern('/files/[...path]', '/files/a/b/c')).toEqual({ path: ['a', 'b', 'c'] })
    })

    it('captures a single trailing segment for catch-all (issue #3622)', () => {
      expect(matchRoutePattern('/files/[...path]', '/files/a')).toEqual({ path: ['a'] })
    })

    it('returns undefined when a catch-all has no segment to consume (issue #3622)', () => {
      expect(matchRoutePattern('/files/[...path]', '/files')).toBeUndefined()
    })

    it('captures trailing segments for optional catch-all (issue #3622)', () => {
      expect(matchRoutePattern('/docs/[[...slug]]', '/docs/a/b')).toEqual({ slug: ['a', 'b'] })
    })

    it('returns an empty array for optional catch-all with no trailing segments (issue #3622)', () => {
      expect(matchRoutePattern('/docs/[[...slug]]', '/docs')).toEqual({ slug: [] })
    })
  })

  describe('findBackendMatch', () => {
    it('should match backend routes', () => {
      const modules: Module[] = [
        {
          id: 'test',
          backendRoutes: [
            {
              pattern: '/backend/settings',
              Component: () => null,
            },
          ],
        },
      ]

      const result = findBackendMatch(modules, '/backend/settings')
      expect(result).toBeDefined()
    })

    it('should match dynamic backend routes', () => {
      const modules: Module[] = [
        {
          id: 'test',
          backendRoutes: [
            {
              pattern: '/backend/users/[id]/edit',
              Component: () => null,
            },
          ],
        },
      ]

      const result = findBackendMatch(modules, '/backend/users/456/edit')
      expect(result).toBeDefined()
      expect(result?.params).toEqual({ id: '456' })
    })
  })

  describe('findApi', () => {
    it('should find API handlers by method and path', () => {
      const mockHandler = async () => new Response('OK')
      const modules: Module[] = [
        {
          id: 'test',
          apis: [
            {
              path: '/users',
              handlers: {
                GET: mockHandler,
                POST: mockHandler,
              },
            },
          ],
        },
      ]

      const getResult = findApi(modules, 'GET', '/users')
      expect(getResult).toBeDefined()
      expect(getResult?.handler).toBe(mockHandler)

      const postResult = findApi(modules, 'POST', '/users')
      expect(postResult).toBeDefined()

      const deleteResult = findApi(modules, 'DELETE', '/users')
      expect(deleteResult).toBeUndefined()
    })

    it('should match dynamic API paths', () => {
      const mockHandler = async () => new Response('OK')
      const modules: Module[] = [
        {
          id: 'test',
          apis: [
            {
              path: '/users/[id]',
              handlers: {
                GET: mockHandler,
              },
            },
          ],
        },
      ]

      const result = findApi(modules, 'GET', '/users/123')
      expect(result).toBeDefined()
      expect(result?.params).toEqual({ id: '123' })
    })

    it('should include requireAuth and requireRoles', () => {
      const mockHandler = async () => new Response('OK')
      const modules: Module[] = [
        {
          id: 'test',
          apis: [
            {
              path: '/admin',
              handlers: { GET: mockHandler },
              requireAuth: true,
              requireRoles: ['admin'],
            },
          ],
        },
      ]

      const result = findApi(modules, 'GET', '/admin')
      expect(result).toBeDefined()
      expect(result?.requireAuth).toBe(true)
      expect(result?.requireRoles).toEqual(['admin'])
    })
  })
})

describe('resolvePageRouteMetadata', () => {
  it('normalizes page metadata aliases into route manifest fields', () => {
    const resolved = resolvePageRouteMetadata('/backend/orders', {
      requireAuth: true,
      requireFeatures: ['sales.orders.view'],
      pageTitle: 'Orders',
      pageTitleKey: 'sales.orders.title',
      pageGroup: 'Sales',
      pageGroupKey: 'sales.group',
      pageOrder: 20,
      pagePriority: 3,
      navHidden: false,
      pageContext: 'main',
      breadcrumb: [{ label: 'Orders' }],
    })

    expect('Component' in resolved).toBe(false)
    expect(resolved).toEqual({
      pattern: '/backend/orders',
      requireAuth: true,
      requireRoles: undefined,
      requireFeatures: ['sales.orders.view'],
      requireCustomerAuth: undefined,
      requireCustomerFeatures: undefined,
      nav: undefined,
      title: 'Orders',
      titleKey: 'sales.orders.title',
      group: 'Sales',
      groupKey: 'sales.group',
      icon: undefined,
      order: 20,
      priority: 3,
      navHidden: false,
      pageParent: undefined,
      visible: undefined,
      enabled: undefined,
      breadcrumb: [{ label: 'Orders' }],
      pageContext: 'main',
      placement: undefined,
    })
  })

  it('carries pageParent into the manifest, including the explicit null opt-out', () => {
    expect(resolvePageRouteMetadata('/backend/reports/dashboards', { pageParent: null }).pageParent).toBeNull()
    expect(
      resolvePageRouteMetadata('/backend/reports/embeds', { pageParent: '/backend/reports/dashboards' }).pageParent,
    ).toBe('/backend/reports/dashboards')
    expect(resolveDeclaredPageRouteMetadata({ pageParent: null })).toEqual({ pageParent: null })
  })
})

describe('Module type with workers', () => {
  it('should allow workers property on Module', () => {
    const module: Module = {
      id: 'test-module',
      workers: [
        {
          id: 'test:worker',
          queue: 'test-queue',
          concurrency: 2,
          handler: async () => {},
        },
      ],
    }

    expect(module.workers).toBeDefined()
    expect(module.workers?.length).toBe(1)
    expect(module.workers?.[0].queue).toBe('test-queue')
  })

  it('should allow subscribers property on Module', () => {
    const module: Module = {
      id: 'test-module',
      subscribers: [
        {
          id: 'test:subscriber',
          event: 'user.created',
          handler: async () => {},
        },
      ],
    }

    expect(module.subscribers).toBeDefined()
    expect(module.subscribers?.length).toBe(1)
    expect(module.subscribers?.[0].event).toBe('user.created')
  })
})

describe('Lazy module handlers', () => {
  it('loads subscriber handlers lazily and caches the module', async () => {
    const handler = jest.fn(async () => undefined)
    const loadModule = jest.fn(async () => ({ default: handler }))
    const lazyHandler = createLazyModuleSubscriber(loadModule, 'subscriber:test')

    await lazyHandler({ value: 1 }, { ctx: true })
    await lazyHandler({ value: 2 }, { ctx: true })

    expect(loadModule).toHaveBeenCalledTimes(1)
    expect(handler).toHaveBeenCalledTimes(2)
  })

  it('loads worker handlers lazily and caches the module', async () => {
    const handler = jest.fn(async () => undefined)
    const loadModule = jest.fn(async () => ({ default: handler }))
    const lazyHandler = createLazyModuleWorker(loadModule, 'worker:test')

    await lazyHandler({ payload: 1 }, { ctx: true })
    await lazyHandler({ payload: 2 }, { ctx: true })

    expect(loadModule).toHaveBeenCalledTimes(1)
    expect(handler).toHaveBeenCalledTimes(2)
  })

  it('resolves positive finite worker metadata concurrency lazily and caches the module', async () => {
    const loadModule = jest.fn(async () => ({ metadata: { queue: 'invoke-agent', concurrency: 5 } }))
    const resolveConcurrency = createLazyModuleWorkerConcurrencyResolver(loadModule)

    expect(await resolveConcurrency()).toBe(5)
    expect(await resolveConcurrency()).toBe(5)
    expect(loadModule).toHaveBeenCalledTimes(1)
  })

  it('floors fractional positive concurrency and returns undefined for non-positive or non-finite values', async () => {
    expect(
      await createLazyModuleWorkerConcurrencyResolver(async () => ({ metadata: { concurrency: 3.9 } }))(),
    ).toBe(3)
    for (const invalid of [0, -2, 0.5, Number.NaN, Number.POSITIVE_INFINITY, '5', undefined, null]) {
      expect(
        await createLazyModuleWorkerConcurrencyResolver(async () => ({ metadata: { concurrency: invalid } }))(),
      ).toBeUndefined()
    }
    expect(await createLazyModuleWorkerConcurrencyResolver(async () => ({}))()).toBeUndefined()
  })

  it('clears the cached promise if loading fails so a later call can retry', async () => {
    const loadModule = jest
      .fn<Promise<unknown>, []>()
      .mockRejectedValueOnce(new Error('transient import error'))
      .mockResolvedValueOnce({ metadata: { concurrency: 4 } })
    const resolveConcurrency = createLazyModuleWorkerConcurrencyResolver(loadModule)

    await expect(resolveConcurrency()).rejects.toThrow('transient import error')
    expect(await resolveConcurrency()).toBe(4)
    expect(loadModule).toHaveBeenCalledTimes(2)
  })
})

describe('sortRoutesBySpecificity', () => {
  function routes(patterns: string[]) {
    return patterns.map((p) => ({ pattern: p }))
  }

  it('places literal segments before dynamic segments', () => {
    const sorted = sortRoutesBySpecificity(routes(['/things/[id]', '/things/new']))
    expect(sorted.map((r) => r.pattern)).toEqual(['/things/new', '/things/[id]'])
  })

  it('places dynamic segments before catch-all segments', () => {
    const sorted = sortRoutesBySpecificity(routes(['/docs/[...slug]', '/docs/[id]']))
    expect(sorted.map((r) => r.pattern)).toEqual(['/docs/[id]', '/docs/[...slug]'])
  })

  it('places literal before catch-all segments', () => {
    const sorted = sortRoutesBySpecificity(routes(['/docs/[...slug]', '/docs/intro']))
    expect(sorted.map((r) => r.pattern)).toEqual(['/docs/intro', '/docs/[...slug]'])
  })

  it('handles multi-segment patterns with mixed specificity', () => {
    const sorted = sortRoutesBySpecificity(routes([
      '/[orgSlug]/portal/case-studies/[id]',
      '/[orgSlug]/portal/case-studies/new',
      '/[orgSlug]/portal/case-studies',
    ]))
    expect(sorted.map((r) => r.pattern)).toEqual([
      '/[orgSlug]/portal/case-studies',
      '/[orgSlug]/portal/case-studies/new',
      '/[orgSlug]/portal/case-studies/[id]',
    ])
  })

  it('treats optional catch-all [[...slug]] as least specific', () => {
    const sorted = sortRoutesBySpecificity(routes(['/[[...slug]]', '/[id]', '/new']))
    expect(sorted.map((r) => r.pattern)).toEqual(['/new', '/[id]', '/[[...slug]]'])
  })

  it('is stable — does not reorder equally specific routes', () => {
    const input = routes(['/a', '/b', '/c'])
    const sorted = sortRoutesBySpecificity(input)
    expect(sorted.map((r) => r.pattern)).toEqual(['/a', '/b', '/c'])
  })

  it('falls back to path when pattern is absent', () => {
    const input = [{ path: '/things/[id]' }, { path: '/things/new' }]
    const sorted = sortRoutesBySpecificity(input)
    expect(sorted.map((r) => r.path)).toEqual(['/things/new', '/things/[id]'])
  })
})

describe('findRouteManifestMatch — specificity (issue #1870)', () => {
  function entry(pattern: string): FrontendRouteManifestEntry {
    return { pattern, moduleId: 'test', load: async () => () => null }
  }

  it('returns the literal route when a literal and a dynamic route both match', () => {
    const routes = sortRoutesBySpecificity([entry('/things/[id]'), entry('/things/new')])
    const match = findRouteManifestMatch(routes, '/things/new')
    expect(match?.route.pattern).toBe('/things/new')
  })

  it('returns the dynamic route when only the dynamic route matches', () => {
    const routes = sortRoutesBySpecificity([entry('/things/[id]'), entry('/things/new')])
    const match = findRouteManifestMatch(routes, '/things/abc-123')
    expect(match?.route.pattern).toBe('/things/[id]')
    expect(match?.params).toEqual({ id: 'abc-123' })
  })

  it('picks literal over catch-all', () => {
    const routes = sortRoutesBySpecificity([entry('/docs/[...slug]'), entry('/docs/intro')])
    const match = findRouteManifestMatch(routes, '/docs/intro')
    expect(match?.route.pattern).toBe('/docs/intro')
  })

  it('picks dynamic over catch-all', () => {
    const routes = sortRoutesBySpecificity([entry('/docs/[...slug]'), entry('/docs/[id]')])
    const match = findRouteManifestMatch(routes, '/docs/getting-started')
    expect(match?.route.pattern).toBe('/docs/[id]')
  })

  // Direct-consumer tests — the Next.js catch-all `[...slug]` pages import
  // `frontendRoutes`/`backendRoutes` from the generated manifests and pass them
  // straight to `findRouteManifestMatch` without going through
  // `register*RouteManifests` first. These tests pin that path: the matcher
  // must sort internally so the user-facing bug from issue #1870 stays fixed.
  it('picks the literal route from an unsorted (literal-after-dynamic) array', () => {
    const unsorted = [entry('/things/[id]'), entry('/things/new')]
    const match = findRouteManifestMatch(unsorted, '/things/new')
    expect(match?.route.pattern).toBe('/things/new')
  })

  it('picks the literal route from an unsorted (catch-all-after-literal) array', () => {
    const unsorted = [entry('/docs/[...slug]'), entry('/docs/intro')]
    const match = findRouteManifestMatch(unsorted, '/docs/intro')
    expect(match?.route.pattern).toBe('/docs/intro')
  })

  it('still picks dynamic over catch-all when input is unsorted', () => {
    const unsorted = [entry('/docs/[...slug]'), entry('/docs/[id]')]
    const match = findRouteManifestMatch(unsorted, '/docs/getting-started')
    expect(match?.route.pattern).toBe('/docs/[id]')
  })
})

describe('findApiRouteManifestMatch — specificity (issue #1870)', () => {
  function apiEntry(path: string): ApiRouteManifestEntry {
    return { path, moduleId: 'test', kind: 'route-file', methods: ['GET'], load: async () => ({}) }
  }

  it('returns the literal API route over the dynamic one', () => {
    const routes = sortRoutesBySpecificity([apiEntry('/api/things/[id]'), apiEntry('/api/things/new')])
    const match = findApiRouteManifestMatch(routes, 'GET', '/api/things/new')
    expect(match?.route.path).toBe('/api/things/new')
  })

  it('returns the dynamic API route when only it matches', () => {
    const routes = sortRoutesBySpecificity([apiEntry('/api/things/[id]'), apiEntry('/api/things/new')])
    const match = findApiRouteManifestMatch(routes, 'GET', '/api/things/abc-123')
    expect(match?.route.path).toBe('/api/things/[id]')
  })

  // Direct-consumer test mirroring the API catch-all `/app/api/[...slug]/route.ts`:
  // generated `apiRoutes` is passed to the matcher without first calling
  // `registerApiRouteManifests`. Matcher must sort internally.
  it('picks the literal API route from an unsorted array', () => {
    const unsorted = [apiEntry('/api/things/[id]'), apiEntry('/api/things/new')]
    const match = findApiRouteManifestMatch(unsorted, 'GET', '/api/things/new')
    expect(match?.route.path).toBe('/api/things/new')
  })

  it.each([
    ['normal spelling', 'http://localhost/api/auth/users/AbC-123?view=full', '/auth/users/AbC-123'],
    ['mixed-case alias', 'http://localhost/api/AUTH/users/AbC-123?view=full', '/AUTH/users/AbC-123'],
    ['percent-encoded alias', 'http://localhost/api/%61uth/users/AbC-123?view=full', '/auth/users/AbC-123'],
  ])('binds the authored static route as canonical identity for %s', (_label, url, dispatcherPath) => {
    const request = new Request(url)
    const routes = [apiEntry('/auth/users/[id]')]
    const match = findApiRouteManifestMatch(routes, 'GET', dispatcherPath, request)

    expect(match?.params).toEqual({ id: 'AbC-123' })
    expect(getMatchedApiRoutePath(request)).toBe('/auth/users/AbC-123')
    expect(resolveApiInterceptorRoutePath(request.clone())).toBe('auth/users/AbC-123')
    expect(resolveApiInterceptorRoutePath(new Request(request.url, request))).toBe('auth/users/AbC-123')
    expect(new URL(request.url).searchParams.get('view')).toBe('full')
  })

  it('preserves catch-all parameter values in the canonical identity', () => {
    const request = new Request('http://localhost/api/DOCS/guides/Getting-Started')
    const routes = [apiEntry('/docs/[...slug]')]
    const match = findApiRouteManifestMatch(
      routes,
      'GET',
      '/DOCS/guides/Getting-Started',
      request,
    )

    expect(match?.params).toEqual({ slug: ['guides', 'Getting-Started'] })
    expect(getMatchedApiRoutePath(request)).toBe('/docs/guides/Getting-Started')
    expect(resolveApiInterceptorRoutePath(request.clone())).toBe('docs/guides/Getting-Started')
    expect(resolveApiInterceptorRoutePath(new Request(request.url, request))).toBe('docs/guides/Getting-Started')
  })

  it('fails closed for an attacker-supplied route identity token', () => {
    const request = new Request('http://localhost/api/AUTH/users/AbC-123', {
      headers: { 'x-open-mercato-route-identity': 'attacker-controlled' },
    })

    expect(resolveApiInterceptorRoutePath(request)).toBeNull()
    expect(resolveApiInterceptorRoutePath(request.clone())).toBeNull()
  })

  it('bounds clone-capability state and fails closed after eviction', () => {
    const routes = [apiEntry('/auth/users/[id]')]
    let firstClone: Request | null = null
    let lastClone: Request | null = null

    for (let index = 0; index < 4200; index += 1) {
      const request = new Request(`http://localhost/api/auth/users/user-${index}`)
      expect(findApiRouteManifestMatch(
        routes,
        'GET',
        `/auth/users/user-${index}`,
        request,
      )).toBeDefined()
      if (index === 0) firstClone = request.clone()
      if (index === 4199) lastClone = request.clone()
    }

    expect(firstClone).not.toBeNull()
    expect(lastClone).not.toBeNull()
    expect(resolveApiInterceptorRoutePath(firstClone!)).toBeNull()
    expect(resolveApiInterceptorRoutePath(lastClone!)).toBe('auth/users/user-4199')
  })

  it('fails closed before binding a route when the request path has malformed encoding', () => {
    const request = new Request('http://localhost/api/auth/%ZZ')
    const match = findApiRouteManifestMatch(
      [apiEntry('/auth/[id]')],
      'GET',
      '/auth/%ZZ',
      request,
    )

    expect(match).toBeUndefined()
    expect(getMatchedApiRoutePath(request)).toBeUndefined()
  })

  it('keeps the three-argument matcher contract for non-request consumers', () => {
    const match = findApiRouteManifestMatch(
      [apiEntry('/auth/users/[id]')],
      'GET',
      '/AUTH/users/AbC-123',
    )

    expect(match?.route.path).toBe('/auth/users/[id]')
    expect(match?.params).toEqual({ id: 'AbC-123' })
  })
})

describe('registerFrontendRouteManifests — sorts on registration (issue #1870)', () => {
  function entry(pattern: string): FrontendRouteManifestEntry {
    return { pattern, moduleId: 'test', load: async () => () => null }
  }

  afterEach(() => {
    registerFrontendRouteManifests([])
  })

  it('stores routes pre-sorted by specificity so first-match-wins works correctly', () => {
    registerFrontendRouteManifests([entry('/things/[id]'), entry('/things/new')])
    const stored = getFrontendRouteManifests()
    expect(stored[0].pattern).toBe('/things/new')
    expect(stored[1].pattern).toBe('/things/[id]')
  })
})
