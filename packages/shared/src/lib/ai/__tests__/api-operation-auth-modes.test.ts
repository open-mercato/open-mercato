import { asValue, createContainer } from 'awilix'
import { z } from 'zod'
import { getRouteFeatureContext } from '../../access/routeContext'
import { resolveAuthFromRequestDetailed, type AuthContext } from '../../auth/server'
import { CrudHttpError } from '../../crud/errors'
import { registerApiInterceptors } from '../../crud/interceptor-registry'
import { createAiApiOperationRunner, isApprovedAiMutation } from '../api-operation-runner'
import { resolveSessionReadUserId } from '../session-user'

function makeScopedContainer(options: {
  allowed?: boolean
  selectedId?: string | null
  allowedIds?: string[] | null
  selectionRejected?: boolean
} = {}) {
  const authorizeFeatureRead = jest.fn(async () => options.allowed ?? true)
  const resolveForRequest = jest.fn(async () => ({
    selectedId: options.selectedId !== undefined ? options.selectedId : 'org-1',
    filterIds: options.allowedIds !== undefined ? options.allowedIds : ['org-1'],
    allowedIds: options.allowedIds !== undefined ? options.allowedIds : ['org-1'],
    tenantId: 'tenant-1',
    ...(options.selectionRejected ? { selectionRejected: true } : {}),
  }))
  const container = createContainer().register({
    organizationScopeService: asValue({ authorizeFeatureRead, resolveForRequest }),
    rbacService: asValue({
      loadAcl: async () => ({ isSuperAdmin: false, features: ['example.records.manage'], organizations: ['org-1'] }),
    }),
    em: asValue({}),
  })
  return { container, authorizeFeatureRead, resolveForRequest }
}

describe('staff API operation runner authentication boundaries', () => {
  beforeEach(() => {
    registerApiInterceptors([])
  })

  afterEach(() => {
    registerApiInterceptors([])
  })

  it.each(['customer', 'scim', 'custom', 'invalid'])('rejects %s routes before invoking the handler', async (requireAuth) => {
    const handler = jest.fn(() => new Response(null, { status: 204 }))
    const path = '/example/account'
    const runner = createAiApiOperationRunner({
      container: createContainer(),
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      userId: 'staff-1',
      userFeatures: ['*'],
      isSuperAdmin: true,
      tool: {
        name: 'read_account',
        description: 'Read an account',
        inputSchema: z.object({}),
        handler: async () => null,
      },
    }, {
      apiRoutes: [{
        moduleId: 'example',
        path,
        kind: 'route-file',
        methods: ['GET'],
        load: async () => ({ GET: handler, openApi: {}, metadata: { GET: { requireAuth } } }),
      }],
    })
    await expect(runner.run({ method: 'GET', path })).resolves.toMatchObject({
      success: false,
      statusCode: 403,
      error: expect.stringContaining('[internal]'),
    })
    expect(handler).not.toHaveBeenCalled()
  })

  it.each([
    { approval: undefined, expected: false },
    { approval: 'pending-1', expected: true },
  ])('keeps the key and viewer distinct, marking only a confirmed POST (approved: $expected)', async ({ approval, expected }) => {
    const { container, authorizeFeatureRead } = makeScopedContainer({ selectedId: 'org-2', allowedIds: ['org-2'] })
    const capturedAuths: Array<AuthContext> = []
    const approvals: boolean[] = []
    const capturedRouteCtxs: Array<ReturnType<typeof getRouteFeatureContext>> = []
    const handler = jest.fn(async (req: Request) => {
      approvals.push(isApprovedAiMutation(req))
      capturedAuths.push((await resolveAuthFromRequestDetailed(req)).auth)
      capturedRouteCtxs.push(getRouteFeatureContext(req))
      return Response.json({ ok: true })
    })

    const runner = createAiApiOperationRunner({
      container,
      tenantId: 'tenant-1',
      organizationId: 'org-2',
      userId: 'staff-1',
      principalApiKeyId: 'sess-key-1',
      approvedPendingActionId: approval,
      apiKeyUserId: 'staff-1',
      userFeatures: ['example.records.manage'],
      isSuperAdmin: false,
      tool: {
        name: 'example.write',
        description: 'Write record',
        inputSchema: z.object({}),
        requiredFeatures: ['example.records.manage'],
        isMutation: true,
        handler: async () => null,
      },
    }, {
      apiRoutes: [
        {
          moduleId: 'example',
          path: '/example/records',
          kind: 'route-file',
          methods: ['POST', 'GET'],
          load: async () => ({
            POST: handler,
            GET: handler,
            openApi: {},
            metadata: {
              POST: { requireAuth: true, requireFeatures: ['example.records.manage'] },
              GET: { requireAuth: true },
            },
          }),
        },
      ],
    })

    await expect(runner.run({ method: 'POST', path: '/example/records', body: { name: 'A' } })).resolves.toMatchObject({
      success: true,
      statusCode: 200,
    })
    await expect(runner.run({ method: 'GET', path: '/example/records' })).resolves.toMatchObject({
      success: true,
      statusCode: 200,
    })

    expect(authorizeFeatureRead).toHaveBeenCalledTimes(1)
    expect(approvals).toEqual([expected, false])
    expect(capturedAuths).toHaveLength(2)
    for (const auth of capturedAuths) {
      expect(auth && resolveSessionReadUserId(auth)).toBe('staff-1')
      expect(auth).toMatchObject({
        sub: 'api_key:sess-key-1',
        isApiKey: true,
        keyId: 'sess-key-1',
        userId: 'staff-1',
      })
    }
    expect(capturedRouteCtxs[0]).toEqual({
      requireFeatures: ['example.records.manage'],
      effectiveOrganizationId: 'org-2',
    })
    expect(capturedRouteCtxs[1]).toEqual({
      requireFeatures: [],
      effectiveOrganizationId: 'org-2',
    })
  })

  it('denies POST mutations when organizationScopeService denies feature authorization for the target org', async () => {
    const { container } = makeScopedContainer({ allowed: false })
    const handler = jest.fn(() => Response.json({ ok: true }))
    const runner = createAiApiOperationRunner({
      container,
      tenantId: 'tenant-1',
      organizationId: 'org-b',
      userId: 'staff-1',
      userFeatures: ['example.records.manage'],
      isSuperAdmin: false,
      tool: {
        name: 'example.write',
        description: 'Write record',
        inputSchema: z.object({}),
        requiredFeatures: ['example.records.manage'],
        isMutation: true,
        handler: async () => null,
      },
    }, {
      apiRoutes: [{
        moduleId: 'example',
        path: '/example/records',
        kind: 'route-file',
        methods: ['POST'],
        load: async () => ({
          POST: handler,
          openApi: {},
          metadata: { POST: { requireAuth: true, requireFeatures: ['example.records.manage'] } },
        }),
      }],
    })

    await expect(runner.run({ method: 'POST', path: '/example/records', body: {} })).resolves.toMatchObject({
      success: false,
      statusCode: 403,
    })
    expect(handler).not.toHaveBeenCalled()
  })

  it('executes request-scope before and after API interceptors', async () => {
    registerApiInterceptors([{
      moduleId: 'example',
      interceptors: [{
        id: 'example.req-guard',
        targetRoute: 'example/records',
        methods: ['POST'],
        scope: 'request',
        async before(request) {
          if (request.headers['x-block'] === '1') {
            return { ok: false, statusCode: 451, message: 'Blocked' }
          }
          return { ok: true }
        },
        async after() {
          return { merge: { intercepted: true } }
        },
      }],
    }])
    const { container } = makeScopedContainer()
    const runner = createAiApiOperationRunner({
      container,
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      userId: 'staff-1',
      userFeatures: ['example.records.manage'],
      isSuperAdmin: false,
      tool: {
        name: 'example.write',
        description: 'Write record',
        inputSchema: z.object({}),
        requiredFeatures: ['example.records.manage'],
        isMutation: true,
        handler: async () => null,
      },
    }, {
      apiRoutes: [{
        moduleId: 'example',
        path: '/example/records',
        kind: 'route-file',
        methods: ['POST'],
        load: async () => ({
          POST: async () => Response.json({ id: 'rec-1' }),
          openApi: {},
          metadata: { POST: { requireAuth: true, requireFeatures: ['example.records.manage'] } },
        }),
      }],
    })

    await expect(runner.run({ method: 'POST', path: '/example/records', body: {} })).resolves.toEqual({
      success: true,
      statusCode: 200,
      data: { id: 'rec-1', intercepted: true },
    })
  })

  it('preserves CrudHttpError status codes (404, 409) instead of flattening to 500', async () => {
    const { container } = makeScopedContainer()
    const runner = createAiApiOperationRunner({
      container,
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      userId: 'staff-1',
      userFeatures: ['example.records.manage'],
      isSuperAdmin: false,
      tool: {
        name: 'example.update',
        description: 'Update record',
        inputSchema: z.object({}),
        requiredFeatures: ['example.records.manage'],
        isMutation: true,
        handler: async () => null,
      },
    }, {
      apiRoutes: [{
        moduleId: 'example',
        path: '/example/records',
        kind: 'route-file',
        methods: ['PUT'],
        load: async () => ({
          PUT: async () => {
            throw new CrudHttpError(409, { error: 'Version conflict', code: 'conflict' })
          },
          openApi: {},
          metadata: { PUT: { requireAuth: true, requireFeatures: ['example.records.manage'] } },
        }),
      }],
    })

    await expect(runner.run({ method: 'PUT', path: '/example/records', body: {} })).resolves.toEqual({
      success: false,
      statusCode: 409,
      error: 'Version conflict',
      details: { code: 'conflict' },
    })
  })

  it.each([
    '/example/records/abc?organizationId=victim',
    '/example/records/123#frag',
    '/example/records/123%23frag',
    '/example/records/123%3fa=1',
    '/example/records/%2e%2e/other',
    '/example/records/../other',
    '/example/records/a%2fb',
    '/example/records/a\\b',
    '/example/records/a b',
  ])('rejects unsafe request path %s with 400 before dispatch', async (unsafePath) => {
    const { container } = makeScopedContainer()
    const handler = jest.fn(() => Response.json({ ok: true }))
    const runner = createAiApiOperationRunner({
      container,
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      userId: 'staff-1',
      userFeatures: ['*'],
      isSuperAdmin: true,
      tool: {
        name: 'example.read',
        description: 'Read record',
        inputSchema: z.object({}),
        handler: async () => null,
      },
    }, {
      apiRoutes: [{
        moduleId: 'example',
        path: '/example/records/[id]',
        kind: 'route-file',
        methods: ['GET'],
        load: async () => ({
          GET: handler,
          openApi: {},
          metadata: { GET: { requireAuth: true } },
        }),
      }],
    })

    await expect(runner.run({ method: 'GET', path: unsafePath })).resolves.toMatchObject({
      success: false,
      statusCode: 400,
    })
    expect(handler).not.toHaveBeenCalled()
  })
})
