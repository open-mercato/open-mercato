import { asValue, createContainer } from 'awilix'
import { z } from 'zod'
import { register as registerDirectory } from '@open-mercato/core/modules/directory/di'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import { resolveSessionReadUserId } from '@open-mercato/shared/lib/ai/session-user'
import { createAiApiOperationRunner, normalizePath, type AiToolExecutionContext } from '../ai-api-operation-runner'
import type { ApiRouteManifestEntry } from '@open-mercato/shared/modules/registry'
import { registerApiInterceptors } from '@open-mercato/shared/lib/crud/interceptor-registry'
import {
  runApiInterceptorsAfter,
  runApiInterceptorsBefore,
} from '@open-mercato/shared/lib/crud/interceptor-runner'
import { resolveApiInterceptorRoutePath } from '@open-mercato/shared/lib/modules/api-route-identity'
import {
  TRUSTED_AUTH_CONTEXT_SYMBOL,
  resolveAuthFromRequestDetailed,
  type AuthContext,
} from '@open-mercato/shared/lib/auth/server'
import type { AiToolDefinition, McpToolContext } from '../types'

type CapturedHandlerCall = {
  request: Request
  params: Record<string, string | string[]>
}

function makeTool(
  overrides: Partial<AiToolDefinition> & Pick<AiToolDefinition, 'name'>,
): AiToolDefinition {
  return {
    description: `${overrides.name} description`,
    inputSchema: z.object({}).passthrough(),
    handler: async () => ({ ok: true }),
    ...overrides,
  }
}

function makeCtx(tool: AiToolDefinition): AiToolExecutionContext {
  const container = createContainer().register({
    em: asValue({ find: async () => [{ id: 'org-1', descendantIds: [] }] }),
    rbacService: asValue({
      loadAcl: async () => ({ organizations: null, features: ['*'], isSuperAdmin: true }),
      resolveFeatureOrganizationAccess: async () => ({ unrestricted: true }),
      userHasAllFeatures: async () => true,
    }),
  })
  registerDirectory(container)
  const baseTool: McpToolContext = {
    tenantId: 'tenant-1',
    organizationId: 'org-1',
    userId: 'user-1',
    container,
    userFeatures: ['*'],
    isSuperAdmin: true,
  }
  return { ...baseTool, tool }
}

function makeManifestEntry(overrides: Partial<ApiRouteManifestEntry> & {
  path: string
  load: ApiRouteManifestEntry['load']
  methods: ApiRouteManifestEntry['methods']
}): ApiRouteManifestEntry {
  return {
    moduleId: 'test',
    kind: 'route-file',
    ...overrides,
  }
}

describe('createAiApiOperationRunner', () => {
  let fetchSpy: jest.SpyInstance | null = null

  beforeEach(() => {
    registerApiInterceptors([])
    if (typeof globalThis.fetch === 'function') {
      fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(() => {
        throw new Error('fetch must not be called by the in-process runner')
      })
    } else {
      const mock = jest.fn(() => {
        throw new Error('fetch must not be called by the in-process runner')
      })
      ;(globalThis as unknown as { fetch: typeof fetch }).fetch = mock as unknown as typeof fetch
      fetchSpy = mock as unknown as jest.SpyInstance
    }
  })

  afterEach(() => {
    registerApiInterceptors([])
    fetchSpy?.mockRestore?.()
    fetchSpy = null
  })

  it('resolves a documented GET route and invokes it in-process with parsed query', async () => {
    const captured: CapturedHandlerCall[] = []
    const handler = jest.fn(async (req: Request, ctx?: { params: Record<string, string | string[]> }) => {
      captured.push({ request: req, params: ctx?.params ?? {} })
      return new Response(JSON.stringify({ items: [{ id: 'p1' }], total: 1 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })
    const apiRoutes: ApiRouteManifestEntry[] = [
      makeManifestEntry({
        path: '/customers/people',
        methods: ['GET'],
        load: async () => ({
          GET: handler,
          openApi: { tag: 'Customers', methods: { GET: {} } },
          metadata: { GET: { requireAuth: true, requireFeatures: ['customers.people.view'] } },
        }),
      }),
    ]

    const tool = makeTool({ name: 'customers.list_people', requiredFeatures: ['customers.people.view'] })
    const runner = createAiApiOperationRunner(makeCtx(tool), { apiRoutes })

    const result = await runner.run({
      method: 'GET',
      path: '/customers/people',
      query: { search: 'taylor', page: 1 },
    })

    expect(result).toEqual({
      success: true,
      statusCode: 200,
      data: { items: [{ id: 'p1' }], total: 1 },
    })
    expect(handler).toHaveBeenCalledTimes(1)
    expect(captured).toHaveLength(1)
    expect(captured[0].request.method).toBe('GET')
    const url = new URL(captured[0].request.url)
    expect(url.pathname).toBe('/api/customers/people')
    expect(url.searchParams.get('search')).toBe('taylor')
    expect(url.searchParams.get('page')).toBe('1')
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('rejects undocumented endpoints (route module without openApi export)', async () => {
    const handler = jest.fn(async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }))
    const apiRoutes: ApiRouteManifestEntry[] = [
      makeManifestEntry({
        path: '/internal/secret',
        methods: ['GET'],
        load: async () => ({
          GET: handler,
          metadata: { GET: { requireAuth: true, requireFeatures: ['internal.view'] } },
        }),
      }),
    ]

    const tool = makeTool({ name: 'internal.list', requiredFeatures: ['internal.view'] })
    const runner = createAiApiOperationRunner(makeCtx(tool), { apiRoutes })

    const result = await runner.run({ method: 'GET', path: '/internal/secret' })

    expect(result.success).toBe(false)
    expect(result.statusCode).toBe(501)
    expect(result.error).toMatch(/undocumented/i)
    expect(handler).not.toHaveBeenCalled()
  })

  it('accepts a legacy tool declaration only on the method that declares the complete alternative', async () => {
    const handler = jest.fn(async () => Response.json({ items: [] }))
    const apiRoutes = [makeManifestEntry({
      path: '/customers/todos',
      methods: ['GET', 'POST'],
      load: async () => ({
        GET: handler,
        POST: handler,
        openApi: { methods: { GET: {}, POST: {} } },
        metadata: {
          GET: { requireFeatures: ['customers.interactions.view'], legacyRequireFeatures: [['customers.view', 'customers.people.view']] },
          POST: { requireFeatures: ['customers.interactions.manage'] },
        },
      }),
    })]
    const run = (requiredFeatures: string[], method: 'GET' | 'POST') => createAiApiOperationRunner(
      makeCtx(makeTool({ name: 'customers.list_todos', requiredFeatures })),
      { apiRoutes },
    ).run({ method, path: '/customers/todos' })

    await expect(run(['customers.view', 'customers.people.view'], 'GET')).resolves.toMatchObject({ statusCode: 200 })
    await expect(run(['customers.interactions.view'], 'GET')).resolves.toMatchObject({ statusCode: 200 })
    await expect(run(['customers.view'], 'GET')).resolves.toMatchObject({ statusCode: 403 })
    await expect(run(['customers.view', 'customers.people.view'], 'POST')).resolves.toMatchObject({ statusCode: 403 })
    expect(handler).toHaveBeenCalledTimes(2)
  })

  it('rejects when the manifest entry does not declare the requested method', async () => {
    const handler = jest.fn(async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }))
    const apiRoutes: ApiRouteManifestEntry[] = [
      makeManifestEntry({
        path: '/customers/people',
        methods: ['GET'],
        load: async () => ({
          GET: handler,
          openApi: { tag: 'Customers', methods: { GET: {} } },
        }),
      }),
    ]

    const tool = makeTool({ name: 'customers.create_person', requiredFeatures: ['customers.people.manage'] })
    const runner = createAiApiOperationRunner(makeCtx(tool), { apiRoutes })

    const result = await runner.run({ method: 'POST', path: '/customers/people', body: { name: 'Taylor' } })

    expect(result.success).toBe(false)
    expect(result.statusCode).toBe(404)
  })

  it('rejects mutation routes that declare no requiredFeatures unless allowFeaturelessMutation is set', async () => {
    const handler = jest.fn(async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }))
    const apiRoutes: ApiRouteManifestEntry[] = [
      makeManifestEntry({
        path: '/customers/loose',
        methods: ['POST'],
        load: async () => ({
          POST: handler,
          openApi: { tag: 'Customers', methods: { POST: {} } },
          metadata: { POST: { requireAuth: true } },
        }),
      }),
    ]

    const tool = makeTool({ name: 'customers.loose_write', requiredFeatures: ['customers.people.manage'], isMutation: true })
    const runner = createAiApiOperationRunner(makeCtx(tool), { apiRoutes })

    const denied = await runner.run({ method: 'POST', path: '/customers/loose', body: {} })
    expect(denied.success).toBe(false)
    expect(denied.statusCode).toBe(403)
    expect(denied.error).toMatch(/requiredFeatures/i)
    expect(handler).not.toHaveBeenCalled()

    const allowed = await runner.run({
      method: 'POST',
      path: '/customers/loose',
      body: {},
      allowFeaturelessMutation: true,
    })
    expect(allowed.success).toBe(true)
    expect(allowed.statusCode).toBe(200)
    expect(handler).toHaveBeenCalledTimes(1)
  })

  it('rejects when the tool requiredFeatures do not cover the route requiredFeatures', async () => {
    const handler = jest.fn(async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }))
    const apiRoutes: ApiRouteManifestEntry[] = [
      makeManifestEntry({
        path: '/customers/people',
        methods: ['GET'],
        load: async () => ({
          GET: handler,
          openApi: { tag: 'Customers', methods: { GET: {} } },
          metadata: { GET: { requireAuth: true, requireFeatures: ['customers.people.view'] } },
        }),
      }),
    ]

    const tool = makeTool({ name: 'customers.weak_tool', requiredFeatures: ['catalog.products.view'] })
    const runner = createAiApiOperationRunner(makeCtx(tool), { apiRoutes })

    const result = await runner.run({ method: 'GET', path: '/customers/people' })

    expect(result.success).toBe(false)
    expect(result.statusCode).toBe(403)
    expect(result.error).toMatch(/do not cover/i)
    expect(handler).not.toHaveBeenCalled()
  })

  it.each([
    {
      userId: 'user-1',
      isSuperAdmin: true,
      expectedIdentity: { userId: 'user-1' },
    },
    {
      userId: 'api_key:10000000-0000-4000-8000-000000000001',
      isSuperAdmin: false,
      expectedIdentity: { isApiKey: true, keyId: '10000000-0000-4000-8000-000000000001' },
    },
  ])('propagates the trusted in-process auth context for $userId', async ({ userId, isSuperAdmin, expectedIdentity }) => {
    let resolved: AuthContext = null
    const handler = jest.fn(async (req: Request) => {
      resolved = (await resolveAuthFromRequestDetailed(req)).auth
      const carrier = req as unknown as Record<symbol, unknown>
      const envelope = carrier[TRUSTED_AUTH_CONTEXT_SYMBOL]
      expect(envelope).toBeTruthy()
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })
    const apiRoutes: ApiRouteManifestEntry[] = [
      makeManifestEntry({
        path: '/customers/people',
        methods: ['GET'],
        load: async () => ({
          GET: handler,
          openApi: { tag: 'Customers', methods: { GET: {} } },
          metadata: { GET: { requireAuth: true, requireFeatures: ['customers.people.view'] } },
        }),
      }),
    ]

    const tool = makeTool({ name: 'customers.list_people', requiredFeatures: ['customers.people.view'] })
    const runner = createAiApiOperationRunner({ ...makeCtx(tool), userId, isSuperAdmin }, { apiRoutes })

    const result = await runner.run({ method: 'GET', path: '/customers/people' })

    expect(result.success).toBe(true)
    expect(resolved).toEqual({
      sub: userId,
      tenantId: 'tenant-1',
      orgId: 'org-1',
      roles: [],
      isSuperAdmin,
      ...expectedIdentity,
    })
  })

  it('normalizes a 4xx JSON error response into { success: false, statusCode, error, details }', async () => {
    const apiRoutes: ApiRouteManifestEntry[] = [
      makeManifestEntry({
        path: '/customers/people',
        methods: ['POST'],
        load: async () => ({
          POST: async () => new Response(
            JSON.stringify({ error: 'Validation failed', fieldErrors: { name: ['required'] } }),
            { status: 422, headers: { 'content-type': 'application/json' } },
          ),
          openApi: { tag: 'Customers', methods: { POST: {} } },
          metadata: { POST: { requireAuth: true, requireFeatures: ['customers.people.manage'] } },
        }),
      }),
    ]

    const tool = makeTool({ name: 'customers.create_person', requiredFeatures: ['customers.people.manage'], isMutation: true })
    const runner = createAiApiOperationRunner(makeCtx(tool), { apiRoutes })

    const result = await runner.run({ method: 'POST', path: '/customers/people', body: { name: '' } })

    expect(result).toEqual({
      success: false,
      statusCode: 422,
      error: 'Validation failed',
      details: { fieldErrors: { name: ['required'] } },
    })
  })

  it('normalizes a 2xx JSON response into { success: true, statusCode, data }', async () => {
    const apiRoutes: ApiRouteManifestEntry[] = [
      makeManifestEntry({
        path: '/customers/people',
        methods: ['POST'],
        load: async () => ({
          POST: async () => new Response(
            JSON.stringify({ id: 'p1', personId: 'p1' }),
            { status: 201, headers: { 'content-type': 'application/json' } },
          ),
          openApi: { tag: 'Customers', methods: { POST: {} } },
          metadata: { POST: { requireAuth: true, requireFeatures: ['customers.people.manage'] } },
        }),
      }),
    ]

    const tool = makeTool({ name: 'customers.create_person', requiredFeatures: ['customers.people.manage'], isMutation: true })
    const runner = createAiApiOperationRunner(makeCtx(tool), { apiRoutes })

    const result = await runner.run({ method: 'POST', path: '/customers/people', body: { name: 'Taylor' } })

    expect(result).toEqual({
      success: true,
      statusCode: 201,
      data: { id: 'p1', personId: 'p1' },
    })
  })

  it('routes dynamic path segments into the handler params', async () => {
    let captured: { request: Request; params: Record<string, string | string[]> } | null = null
    const handler = jest.fn(async (req: Request, ctx?: { params: Record<string, string | string[]> }) => {
      captured = { request: req, params: ctx?.params ?? {} }
      return new Response(
        JSON.stringify({ id: ctx?.params?.itemId ?? null }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    })
    const apiRoutes: ApiRouteManifestEntry[] = [
      makeManifestEntry({
        path: '/dashboards/layout/[itemId]',
        methods: ['PATCH'],
        load: async () => ({
          PATCH: handler,
          openApi: { tag: 'Dashboards', methods: { PATCH: {} } },
          metadata: { PATCH: { requireAuth: true, requireFeatures: ['dashboards.manage'] } },
        }),
      }),
    ]

    const tool = makeTool({ name: 'dashboards.update_layout_item', requiredFeatures: ['dashboards.manage'], isMutation: true })
    const runner = createAiApiOperationRunner(makeCtx(tool), { apiRoutes })

    const result = await runner.run({
      method: 'PATCH',
      path: '/dashboards/layout/abc-123',
      body: { x: 0, y: 0 },
    })

    expect(result).toEqual({ success: true, statusCode: 200, data: { id: 'abc-123' } })
    expect(captured).not.toBeNull()
    expect(captured!.params.itemId).toBe('abc-123')
  })

  it.each([
    ['mixed-case', '/CUSTOMERS/PEOPLE'],
    ['percent-encoded', '/customers/%70eople'],
  ])('binds the authored manifest identity for a %s synthetic request', async (_label, path) => {
    registerApiInterceptors([{
      moduleId: 'test',
      interceptors: [
        {
          id: 'test.ai-exact-policy',
          targetRoute: 'customers/people',
          methods: ['GET', 'POST'],
          priority: 10,
          async before(request) {
            if (request.method === 'POST') {
              return { ok: false, statusCode: 451, message: 'Denied by canonical policy' }
            }
            return { ok: true }
          },
          async after() {
            return { merge: { exactPolicyApplied: true } }
          },
        },
        {
          id: 'test.ai-prefix-policy',
          targetRoute: 'customers/*',
          methods: ['GET', 'POST'],
          priority: 20,
          async before() {
            return { ok: true }
          },
          async after() {
            return { merge: { prefixPolicyApplied: true } }
          },
        },
      ],
    }])
    const handler = jest.fn(async (request: Request) => {
      const routePath = resolveApiInterceptorRoutePath(request)
      if (routePath === null) return new Response('{}', { status: 400 })
      const method = request.method === 'POST' ? 'POST' : 'GET'
      const requestPayload = {
        method,
        url: request.url,
        body: {},
        query: {},
        headers: {},
      } as const
      const context = {
        userId: 'user-1',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        em: {} as never,
        container: {} as never,
        userFeatures: ['*'],
      }
      const before = await runApiInterceptorsBefore({
        routePath,
        method,
        request: requestPayload,
        context,
      })
      if (!before.ok) {
        return new Response(JSON.stringify(before.body), {
          status: before.statusCode,
          headers: { 'content-type': 'application/json' },
        })
      }
      const after = await runApiInterceptorsAfter({
        routePath,
        method,
        request: before.request,
        response: { statusCode: 200, body: { routePath }, headers: {} },
        context,
        metadataByInterceptor: before.metadataByInterceptor,
      })
      return new Response(JSON.stringify(after.body), {
        status: after.statusCode,
        headers: { 'content-type': 'application/json' },
      })
    })
    const apiRoutes: ApiRouteManifestEntry[] = [
      makeManifestEntry({
        path: '/customers/people',
        methods: ['GET', 'POST'],
        load: async () => ({
          POST: handler,
          GET: handler,
          openApi: { tag: 'Customers', methods: { GET: {}, POST: {} } },
          metadata: {
            GET: { requireAuth: true, requireFeatures: ['customers.people.manage'] },
            POST: { requireAuth: true, requireFeatures: ['customers.people.manage'] },
          },
        }),
      }),
    ]
    const tool = makeTool({
      name: 'customers.create_person',
      requiredFeatures: ['customers.people.manage'],
      isMutation: true,
    })
    const runner = createAiApiOperationRunner(makeCtx(tool), { apiRoutes })

    const result = await runner.run({ method: 'POST', path, body: { name: 'Taylor' } })
    const allowed = await runner.run({ method: 'GET', path })

    expect(result).toMatchObject({
      success: false,
      statusCode: 451,
      error: 'Denied by canonical policy',
    })
    expect(allowed).toEqual({
      success: true,
      statusCode: 200,
      data: {
        routePath: 'customers/people',
        exactPolicyApplied: true,
        prefixPolicyApplied: true,
      },
    })
    expect(handler).toHaveBeenCalledTimes(2)
  })

  it('fails malformed synthetic request encoding before dispatch', async () => {
    const handler = jest.fn(async () => new Response('{}', {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }))
    const apiRoutes: ApiRouteManifestEntry[] = [
      makeManifestEntry({
        path: '/customers/[id]',
        methods: ['GET'],
        load: async () => ({
          GET: handler,
          openApi: { tag: 'Customers', methods: { GET: {} } },
        }),
      }),
    ]
    const runner = createAiApiOperationRunner(makeCtx(makeTool({ name: 'customers.get' })), { apiRoutes })

    const result = await runner.run({ method: 'GET', path: '/customers/%ZZ' })

    expect(result.success).toBe(false)
    expect(result.statusCode).toBe(400)
    expect(handler).not.toHaveBeenCalled()
  })

  it('falls back to default export for legacy route entries', async () => {
    const legacyHandler = jest.fn(async () => new Response(
      JSON.stringify({ ok: true }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    ))
    const apiRoutes: ApiRouteManifestEntry[] = [
      makeManifestEntry({
        moduleId: 'directory',
        kind: 'legacy',
        method: 'GET',
        path: '/directory/organizations/lookup',
        methods: ['GET'],
        load: async () => ({
          default: legacyHandler,
          openApi: { tag: 'Directory', methods: { GET: {} } },
          metadata: { GET: { requireAuth: false } },
        }),
      }),
    ]

    const tool = makeTool({ name: 'directory.lookup_org' })
    const runner = createAiApiOperationRunner(makeCtx(tool), { apiRoutes })

    const result = await runner.run({ method: 'GET', path: '/directory/organizations/lookup', query: { slug: 'acme' } })

    expect(result.success).toBe(true)
    expect(legacyHandler).toHaveBeenCalledTimes(1)
  })
})

describe('feature scope for in-process reads', () => {
  const feature = 'example.records.view'
  const read = { method: 'GET', path: '/example/records' } as const
  const organizationIds = ['00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002']

  function makeRead(
    grantsByOrganization: Record<string, string[]>,
    overrides: Partial<McpToolContext> = {},
    options: {
      routeMetadata?: Record<string, unknown>
      toolRequiredFeatures?: string[]
      resolveEffectiveOrganization?: jest.Mock
    } = {},
  ) {
    const em = {
      find: async (_entity: unknown, filter: { id?: { $in: string[] } }) => organizationIds
        .filter((id) => !filter.id || filter.id.$in.includes(id))
        .map((id) => ({ id, ancestorIds: [], descendantIds: [] })),
    }
    const rbac = {
      loadAcl: async () => ({ organizations: organizationIds, features: ['example.*'], isSuperAdmin: false }),
      resolveFeatureOrganizationAccess: jest.fn(async (_subject: string, required: string[]) => ({
        unrestricted: false,
        filterOrganizationIds: (candidates: { id: string }[]) => candidates
          .filter(({ id }) => authorizeFeatures(required, { grantedFeatures: grantsByOrganization[id] ?? [] }))
          .map(({ id }) => id),
      })),
      userHasAllFeatures: jest.fn(async (_subject: string, required: string[], scope: { organizationId: string }) =>
        authorizeFeatures(required, { grantedFeatures: grantsByOrganization[scope.organizationId] ?? [] })),
      ...(options.resolveEffectiveOrganization
        ? { resolveEffectiveOrganization: options.resolveEffectiveOrganization }
        : {}),
    }
    const container = createContainer().register({ em: asValue(em), rbacService: asValue(rbac) })
    registerDirectory(container)
    const ctx = {
      ...makeCtx(makeTool({ name: 'example.list_records', requiredFeatures: options.toolRequiredFeatures ?? ['example.*'] })),
      organizationId: null,
      isSuperAdmin: false,
      ...overrides,
      container,
    }
    let capturedAuth: AuthContext = null
    const handler = jest.fn(async (request: Request) => {
      const { auth } = await resolveAuthFromRequestDetailed(request)
      capturedAuth = auth
      const scope = await resolveOrganizationScopeForRequest({ container: createContainer(), auth, request })
      return Response.json({ organizations: scope.filterIds })
    })
    const runner = createAiApiOperationRunner(ctx, {
      apiRoutes: [makeManifestEntry({
        path: read.path,
        methods: ['GET'],
        load: async () => ({
          GET: handler,
          openApi: {},
          metadata: { GET: { requireFeatures: [feature], ...options.routeMetadata } },
        }),
      })],
    })
    return { runner, rbac, handler, getCapturedAuth: () => capturedAuth }
  }

  it.each([
    { channel: 'agent', userId: 'user-1', subject: 'user-1', grants: ['example.*'] },
    { channel: 'mcp', userId: 'api_key:key-1', subject: 'api_key:key-1', grants: ['*'] },
    { channel: 'tools-api', userId: 'user-1', principalApiKeyId: 'session-key', subject: 'api_key:session-key', grants: [feature] },
  ] as const)('binds eligible organizations to the $channel route request', async ({ subject, grants, ...context }) => {
    const organizationId = organizationIds[1]
    const { runner, rbac } = makeRead({ [organizationId]: [...grants] }, context)

    await expect(runner.run(read)).resolves.toMatchObject({ success: true, data: { organizations: [organizationId] } })
    expect(rbac.resolveFeatureOrganizationAccess).toHaveBeenCalledWith(subject, [feature], { tenantId: 'tenant-1' })
    expect(rbac.userHasAllFeatures).toHaveBeenCalledWith(subject, [feature], { tenantId: 'tenant-1', organizationId })
  })

  it('preserves API-key identity and verified session user on principalApiKeyId reads without leaking ctx.userId', async () => {
    const organizationId = organizationIds[0]
    const plainKey = makeRead({ [organizationId]: [feature] }, {
      userId: 'creator-user',
      principalApiKeyId: 'plain-key',
    })
    await expect(plainKey.runner.run(read)).resolves.toMatchObject({ success: true })
    expect(resolveSessionReadUserId(plainKey.getCapturedAuth()!)).toBeNull()
    expect(plainKey.getCapturedAuth()).toEqual({
      sub: 'api_key:plain-key',
      tenantId: 'tenant-1',
      orgId: null,
      roles: [],
      isSuperAdmin: false,
      isApiKey: true,
      keyId: 'plain-key',
    })

    const sessionKey = makeRead({ [organizationId]: [feature] }, {
      userId: 'creator-user',
      principalApiKeyId: 'session-key',
      apiKeyUserId: 'verified-session-user',
    })
    await expect(sessionKey.runner.run(read)).resolves.toMatchObject({ success: true })
    expect(resolveSessionReadUserId(sessionKey.getCapturedAuth()!)).toBe('verified-session-user')
    // The marker is in-process only and cannot be reproduced by copying metadata.
    expect(resolveSessionReadUserId({ ...sessionKey.getCapturedAuth()! })).toBeNull()
    expect(sessionKey.getCapturedAuth()).toEqual({
      sub: 'api_key:session-key',
      tenantId: 'tenant-1',
      orgId: null,
      roles: [],
      isSuperAdmin: false,
      isApiKey: true,
      keyId: 'session-key',
      userId: 'verified-session-user',
    })
  })

  it('honors legacyRequireFeatures during organization read scoping and authorization', async () => {
    const legacySet = ['legacy.records.view', 'legacy.records.list']
    const entitledOrg = organizationIds[1]
    const allowed = makeRead(
      {
        [organizationIds[0]]: ['legacy.records.view'],
        [entitledOrg]: legacySet,
      },
      {},
      {
        routeMetadata: { legacyRequireFeatures: [legacySet] },
        toolRequiredFeatures: legacySet,
      },
    )

    await expect(allowed.runner.run(read)).resolves.toMatchObject({
      success: true,
      data: { organizations: [entitledOrg] },
    })
    expect(allowed.rbac.resolveFeatureOrganizationAccess).toHaveBeenCalledWith('user-1', [feature], { tenantId: 'tenant-1' })
    expect(allowed.rbac.resolveFeatureOrganizationAccess).toHaveBeenCalledWith('user-1', legacySet, { tenantId: 'tenant-1' })
    expect(allowed.rbac.userHasAllFeatures).toHaveBeenCalledWith('user-1', legacySet, {
      tenantId: 'tenant-1',
      organizationId: entitledOrg,
    })

    const denied = makeRead(
      { [organizationIds[0]]: ['legacy.records.view'] },
      {},
      {
        routeMetadata: { legacyRequireFeatures: [legacySet] },
        toolRequiredFeatures: legacySet,
      },
    )
    await expect(denied.runner.run(read)).resolves.toMatchObject({ success: false, statusCode: 403 })
    expect(denied.handler).not.toHaveBeenCalled()
  })

  it('denies a read with 403 when resolveFeatureCheckContext reports outsideScope', async () => {
    const organizationId = organizationIds[0]
    const resolveEffectiveOrganization = jest.fn(async () => ({
      organizationId: null,
      allowedOrganizationIds: [organizationId],
      outsideScope: true,
    }))
    const { runner, handler, rbac } = makeRead(
      { [organizationId]: [feature] },
      { organizationId },
      { resolveEffectiveOrganization },
    )

    await expect(runner.run(read)).resolves.toMatchObject({ success: false, statusCode: 403 })
    expect(handler).not.toHaveBeenCalled()
    expect(rbac.userHasAllFeatures).not.toHaveBeenCalled()
  })

  it('denies a read when the organization scope has no entitled organization', async () => {
    const { runner, handler } = makeRead({})

    await expect(runner.run(read)).resolves.toMatchObject({ success: false, statusCode: 403 })
    expect(handler).not.toHaveBeenCalled()
  })

  it('checks the feature in the selected organization', async () => {
    const organizationId = organizationIds[0]
    const { runner, rbac } = makeRead({ [organizationId]: [feature] }, { organizationId })

    await expect(runner.run(read)).resolves.toMatchObject({ success: true })
    expect(rbac.userHasAllFeatures).toHaveBeenCalledWith('user-1', [feature], { tenantId: 'tenant-1', organizationId })
  })

  it('refuses to dispatch when feature scope cannot be resolved', async () => {
    const { runner, rbac, handler } = makeRead({})
    rbac.resolveFeatureOrganizationAccess.mockRejectedValueOnce(new Error('Synthetic scope lookup failure'))

    await expect(runner.run(read)).resolves.toMatchObject({ success: false, statusCode: 503 })
    expect(handler).not.toHaveBeenCalled()
  })
})

describe('normalizePath (CodeQL js/polynomial-redos regression)', () => {
  it('returns "/" for empty / non-string input', () => {
    expect(normalizePath('')).toBe('/')
    // Defensive: the type system says string-only, but agent inputs are JSON.
    expect(normalizePath(undefined as unknown as string)).toBe('/')
    expect(normalizePath(null as unknown as string)).toBe('/')
  })

  it('preserves a path that already starts with "/" and has no trailing slash', () => {
    expect(normalizePath('/api/customers/people')).toBe('/api/customers/people')
  })

  it('prepends "/" when the input does not start with one', () => {
    expect(normalizePath('api/foo')).toBe('/api/foo')
  })

  it('strips a single trailing slash', () => {
    expect(normalizePath('/api/foo/')).toBe('/api/foo')
  })

  it('strips multiple trailing slashes', () => {
    expect(normalizePath('/api/foo///')).toBe('/api/foo')
    expect(normalizePath('/a/b/c////')).toBe('/a/b/c')
  })

  it('returns "/" for the all-slashes edge case (matches the previous regex behavior)', () => {
    expect(normalizePath('/')).toBe('/')
    expect(normalizePath('//')).toBe('/')
    expect(normalizePath('////')).toBe('/')
  })

  it('runs in linear time on long runs of trailing slashes (no polynomial backtracking)', () => {
    // The previous implementation `trimmed.replace(/\/+$/, '')` was flagged by
    // CodeQL js/polynomial-redos. A 1M-character all-slash input must complete
    // in a small bounded budget — anything in the multi-second range would
    // indicate the regex regression has crept back in.
    const huge = '/'.repeat(1_000_000)
    const start = Date.now()
    const out = normalizePath(huge)
    const elapsed = Date.now() - start
    expect(out).toBe('/')
    // 1000ms is intentionally loose so slow CI runners don't flake. The linear
    // scan typically finishes in <20ms; the polynomial-backtracking regression
    // would take several seconds, so this budget still catches it.
    expect(elapsed).toBeLessThan(1000)
  })

  it('only strips trailing slashes — never internal ones', () => {
    expect(normalizePath('/api//customers//people')).toBe('/api//customers//people')
    expect(normalizePath('/api//customers//people///')).toBe('/api//customers//people')
  })
})
