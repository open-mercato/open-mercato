import { registerModules } from '@open-mercato/shared/lib/modules/registry'
import { registerTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type { ApiRouteManifestEntry } from '@open-mercato/shared/modules/registry'
import {
  collectOpenMercatoEndpointOptionsFromDocument,
  dedupeOpenMercatoEndpointOptions,
  findCurrentOpenMercatoEndpointOption,
  findOpenMercatoEndpointOption,
  getCurrentOpenMercatoEndpointOptions,
  isSelectableOpenMercatoApiKeyProfile,
  validateOpenMercatoCallActions,
} from '../openmercato-call-options'
import type { OpenMercatoEndpointOption } from '../openmercato-call-options-types'

type RouteRegistryModule = typeof import('@open-mercato/shared/modules/registry')

function loadApiBundleRouteRegistry(): RouteRegistryModule {
  let loaded: RouteRegistryModule | null = null
  jest.isolateModules(() => {
    loaded = require('@open-mercato/shared/modules/registry') as RouteRegistryModule
  })
  if (!loaded) throw new Error('[internal] route registry failed to load')
  return loaded
}

describe('OpenMercato call options', () => {
  afterEach(() => {
    loadApiBundleRouteRegistry().registerApiRouteManifests([])
  })

  test('resolves endpoints registered by the API bundle when the page bundle bootstrapped modules without apis', async () => {
    registerModules([{ id: 'customers' }])
    const companiesRoute: ApiRouteManifestEntry = {
      moduleId: 'customers',
      kind: 'route-file',
      path: '/customers/companies',
      methods: ['GET', 'PUT'],
      load: async () => ({
        openApi: { methods: { PUT: { summary: 'Update company' } } },
      }),
    }
    const loadExcludedRoute = jest.fn(async () => ({}))
    loadApiBundleRouteRegistry().registerApiRouteManifests([
      companiesRoute,
      { moduleId: 'auth', kind: 'route-file', path: '/auth/login', methods: ['POST'], load: loadExcludedRoute },
      { moduleId: 'business_rules', kind: 'route-file', path: '/api/business_rules/execute/', methods: ['POST'], load: loadExcludedRoute },
    ])

    const options = await getCurrentOpenMercatoEndpointOptions()

    expect(findOpenMercatoEndpointOption('/api/customers/companies', 'PUT', options)).toMatchObject({
      id: 'PUT /api/customers/companies',
      summary: 'Update company',
    })
    expect(options.map((option) => option.id)).toEqual(['GET /api/customers/companies', 'PUT /api/customers/companies'])
    expect(loadExcludedRoute).not.toHaveBeenCalled()
  })

  test('findCurrentOpenMercatoEndpointOption loads only the matching manifest entry and preserves exclusions', async () => {
    registerModules([{ id: 'customers' }])
    const loadPeopleRoute = jest.fn(async () => ({
      openApi: { methods: { GET: { summary: 'List people' } } },
    }))
    const loadUnrelatedRoute = jest.fn(async () => ({
      openApi: { methods: { GET: { summary: 'Unrelated' } } },
    }))
    const loadDeprecatedRoute = jest.fn(async () => ({
      openApi: { methods: { GET: { summary: 'Deprecated', deprecated: true } } },
    }))
    loadApiBundleRouteRegistry().registerApiRouteManifests([
      { moduleId: 'customers', kind: 'route-file', path: '/customers/people', methods: ['GET', 'POST'], load: loadPeopleRoute },
      { moduleId: 'sales', kind: 'route-file', path: '/sales/orders', methods: ['GET'], load: loadUnrelatedRoute },
      { moduleId: 'sales', kind: 'route-file', path: '/sales/legacy', methods: ['GET'], load: loadDeprecatedRoute },
      { moduleId: 'auth', kind: 'route-file', path: '/auth/login', methods: ['POST'], load: loadUnrelatedRoute },
      { moduleId: 'business_rules', kind: 'route-file', path: '/business_rules/execute', methods: ['POST'], load: loadUnrelatedRoute },
    ])

    await expect(findCurrentOpenMercatoEndpointOption('/api/customers/people', 'get')).resolves.toMatchObject({
      id: 'GET /api/customers/people',
      path: '/api/customers/people',
      method: 'GET',
      summary: 'List people',
    })
    expect(loadPeopleRoute).toHaveBeenCalledTimes(1)
    expect(loadUnrelatedRoute).not.toHaveBeenCalled()

    await expect(findCurrentOpenMercatoEndpointOption('/api/sales/legacy', 'GET')).resolves.toBeNull()
    expect(loadDeprecatedRoute).toHaveBeenCalledTimes(1)

    for (const [endpoint, method] of [
      ['/api/auth/login', 'POST'],
      ['/api/business_rules/execute', 'POST'],
      ['/api/business_rules/execute/', 'POST'],
      ['/api/customers/people/', 'GET'],
      ['/api/customers/people/options', 'GET'],
      ['/api/customers/people/{id}', 'GET'],
      ['/api/docs/openapi', 'GET'],
      ['/api/business_rules/openmercato-call-options', 'GET'],
      ['https://evil.example/api/customers/people', 'GET'],
      ['/api/customers/people', 'DELETE'],
    ] as const) {
      await expect(findCurrentOpenMercatoEndpointOption(endpoint, method)).resolves.toBeNull()
    }
    expect(loadUnrelatedRoute).not.toHaveBeenCalled()
  })

  test('findCurrentOpenMercatoEndpointOption returns null when no manifests are registered', async () => {
    registerModules([{ id: 'customers' }])
    loadApiBundleRouteRegistry().registerApiRouteManifests([])

    await expect(findCurrentOpenMercatoEndpointOption('/api/customers/people', 'GET')).resolves.toBeNull()
  })

  test('findCurrentOpenMercatoEndpointOption fails closed and reports telemetry when route.load() throws', async () => {
    registerModules([{ id: 'customers' }])
    const loadError = new Error('broken route import')
    const reportError = jest.fn()
    const unregisterTelemetry = registerTelemetryRuntime({
      canUseGlobalTracePropagation: () => false,
      captureTraceContext: () => ({}),
      continueTrace: (_carrier, _name, fn) => fn(),
      recordHttpDuration: () => undefined,
      reportError,
      shutdown: async () => undefined,
    })
    loadApiBundleRouteRegistry().registerApiRouteManifests([
      {
        moduleId: 'customers',
        kind: 'route-file',
        path: '/customers/deprecated-broken',
        methods: ['GET'],
        load: async () => {
          throw loadError
        },
      },
    ])

    try {
      await expect(findCurrentOpenMercatoEndpointOption('/api/customers/deprecated-broken', 'GET')).resolves.toBeNull()
      expect(reportError).toHaveBeenCalledWith(loadError, {
        module: 'business_rules',
        code: 'business_rules.openmercato_route_load_failed',
      })
    } finally {
      unregisterTelemetry()
    }
  })

  test('validateOpenMercatoCallActions loads only referenced manifest entries when endpointOptions is omitted', async () => {
    registerModules([{ id: 'customers' }])
    const apiKeyId = '00000000-0000-4000-8000-000000000001'
    const loadPeopleRoute = jest.fn(async () => ({
      openApi: { methods: { GET: { summary: 'List people' } } },
    }))
    const loadUnrelatedRoute = jest.fn(async () => ({
      openApi: { methods: { GET: { summary: 'Orders' } } },
    }))
    loadApiBundleRouteRegistry().registerApiRouteManifests([
      { moduleId: 'customers', kind: 'route-file', path: '/customers/people', methods: ['GET'], load: loadPeopleRoute },
      { moduleId: 'sales', kind: 'route-file', path: '/sales/orders', methods: ['GET'], load: loadUnrelatedRoute },
    ])
    const em = {
      findOne: jest.fn(async () => ({
        id: apiKeyId,
        name: 'Profile Key',
        rolesJson: ['role-1'],
        expiresAt: null,
      })),
    } as any

    const errors = await validateOpenMercatoCallActions(
      em,
      [
        { type: 'CALL_OPEN_MERCATO', config: { endpoint: '/api/customers/people', method: 'GET', apiKeyId } },
        { type: 'CALL_OPEN_MERCATO', config: { endpoint: '/api/customers/people', method: 'get', apiKeyId } },
      ],
      { tenantId: 'tenant-1', organizationId: 'org-1' },
    )

    expect(errors).toEqual([])
    expect(loadPeopleRoute).toHaveBeenCalledTimes(1)
    expect(loadUnrelatedRoute).not.toHaveBeenCalled()
  })

  test('getCurrentOpenMercatoEndpointOptions also fails closed when route.load() throws', async () => {
    registerModules([{ id: 'customers' }])
    const loadBroken = jest.fn(async () => {
      throw new Error('cannot import route')
    })
    const loadHealthy = jest.fn(async () => ({
      openApi: { methods: { GET: { summary: 'List people' } } },
    }))
    loadApiBundleRouteRegistry().registerApiRouteManifests([
      { moduleId: 'customers', kind: 'route-file', path: '/customers/broken', methods: ['GET'], load: loadBroken },
      { moduleId: 'customers', kind: 'route-file', path: '/customers/people', methods: ['GET'], load: loadHealthy },
    ])

    const options = await getCurrentOpenMercatoEndpointOptions()

    expect(options.map((option) => option.id)).toEqual(['GET /api/customers/people'])
    expect(loadBroken).toHaveBeenCalledTimes(1)
    expect(loadHealthy).toHaveBeenCalledTimes(1)
  })

  test('validateOpenMercatoCallActions memoizes unavailable lookups and skips them for grantCeilingOnly', async () => {
    registerModules([{ id: 'customers' }])
    const apiKeyId = '00000000-0000-4000-8000-000000000001'
    const loadDeprecated = jest.fn(async () => ({
      openApi: { methods: { GET: { deprecated: true } } },
    }))
    loadApiBundleRouteRegistry().registerApiRouteManifests([
      { moduleId: 'customers', kind: 'route-file', path: '/customers/old', methods: ['GET'], load: loadDeprecated },
    ])
    const em = {
      findOne: jest.fn(async () => ({
        id: apiKeyId,
        name: 'Profile Key',
        rolesJson: ['role-1'],
        expiresAt: null,
      })),
    } as any

    const errors = await validateOpenMercatoCallActions(
      em,
      [
        { type: 'CALL_OPEN_MERCATO', config: { endpoint: '/api/customers/old', method: 'GET', apiKeyId } },
        { type: 'CALL_OPEN_MERCATO', config: { endpoint: '/api/customers/old', method: 'get', apiKeyId } },
      ],
      { tenantId: 'tenant-1', organizationId: 'org-1' },
    )
    expect(errors).toHaveLength(2)
    expect(loadDeprecated).toHaveBeenCalledTimes(1)

    await validateOpenMercatoCallActions(
      em,
      [{ type: 'CALL_OPEN_MERCATO', config: { endpoint: '/api/customers/old', method: 'GET', apiKeyId } }],
      { tenantId: 'tenant-1', organizationId: 'org-1' },
      undefined,
      { grantCeilingOnly: true },
    )
    expect(loadDeprecated).toHaveBeenCalledTimes(1)
  })

  test('deduplicates endpoint options by method and path id', () => {
    const options: OpenMercatoEndpointOption[] = [
      {
        id: 'GET /api/example/items',
        path: '/api/example/items',
        method: 'GET',
        label: 'GET /api/example/items',
        summary: null,
        operationId: null,
      },
      {
        id: 'GET /api/example/items',
        path: '/api/example/items',
        method: 'GET',
        label: 'GET /api/example/items - List example items',
        summary: 'List example items',
        operationId: 'listExampleItems',
      },
      {
        id: 'POST /api/example/items',
        path: '/api/example/items',
        method: 'POST',
        label: 'POST /api/example/items',
        summary: null,
        operationId: null,
      },
    ]

    expect(dedupeOpenMercatoEndpointOptions(options)).toEqual([
      {
        id: 'GET /api/example/items',
        path: '/api/example/items',
        method: 'GET',
        label: 'GET /api/example/items - List example items',
        summary: 'List example items',
        operationId: 'listExampleItems',
      },
      {
        id: 'POST /api/example/items',
        path: '/api/example/items',
        method: 'POST',
        label: 'POST /api/example/items',
        summary: null,
        operationId: null,
      },
    ])
  })

  test('excludes docs, options, path-parameter, and deprecated endpoints from OpenAPI documents', () => {
    const options = collectOpenMercatoEndpointOptionsFromDocument({
      paths: {
        '/api/currencies/currencies': {
          get: { summary: 'List currencies' },
        },
        '/api/currencies/currencies/options': {
          get: { summary: 'List currency options' },
        },
        '/api/docs/openapi': {
          get: { summary: 'OpenAPI docs' },
        },
        '/api/currencies/currencies/{id}': {
          get: { summary: 'Read currency' },
        },
        '/api/currencies/deprecated': {
          get: { summary: 'Deprecated currencies', deprecated: true },
        },
      },
    })

    expect(options.map((option) => option.id)).toEqual(['GET /api/currencies/currencies'])
  })

  test('excludes staff auth and business rule execution without excluding neighboring routes', () => {
    const options = collectOpenMercatoEndpointOptionsFromDocument({
      paths: {
        '/api/auth': { get: {} },
        '/api/auth/login': { post: {} },
        '/api/business_rules/execute/': { post: {} },
        '/api/auth_tools/status': { get: {} },
        '/api/business_rules/execute_preview': { post: {} },
      },
    })

    expect(options.map((option) => option.id)).toEqual([
      'GET /api/auth_tools/status',
      'POST /api/business_rules/execute_preview',
    ])
  })

  test.each([
    ['sessionTokenHash', { name: 'Normal Key', sessionTokenHash: 'hash-1', sessionToken: null, sessionUserId: null, sessionSecretEncrypted: null }, false],
    ['sessionToken', { name: 'Normal Key', sessionTokenHash: null, sessionToken: 'tok-1', sessionUserId: null, sessionSecretEncrypted: null }, false],
    ['sessionUserId', { name: 'Normal Key', sessionTokenHash: null, sessionToken: null, sessionUserId: 'user-1', sessionSecretEncrypted: null }, false],
    ['sessionSecretEncrypted', { name: 'Normal Key', sessionTokenHash: null, sessionToken: null, sessionUserId: null, sessionSecretEncrypted: 'enc-1' }, false],
    ['reserved __session_ prefix', { name: '__session_abc__', sessionTokenHash: null, sessionToken: null, sessionUserId: null, sessionSecretEncrypted: null }, false],
    ['reserved __workflow_ prefix', { name: '__workflow_run__', sessionTokenHash: null, sessionToken: null, sessionUserId: null, sessionSecretEncrypted: null }, false],
    ['standard operator profile key', { name: 'Automation Profile', sessionTokenHash: null, sessionToken: null, sessionUserId: null, sessionSecretEncrypted: null }, true],
  ])('isSelectableOpenMercatoApiKeyProfile handles %s', (_label, key, expected) => {
    expect(isSelectableOpenMercatoApiKeyProfile(key)).toBe(expected)
  })
})
