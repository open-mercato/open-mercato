import { createContainer } from 'awilix'
import { z } from 'zod'
import { createAiApiOperationRunner } from '../api-operation-runner'

describe('staff API operation runner authentication boundaries', () => {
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
})
