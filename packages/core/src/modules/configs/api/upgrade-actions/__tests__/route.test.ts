import { registerModules } from '@open-mercato/shared/lib/modules/registry'
import type { Module } from '@open-mercato/shared/modules/registry'
import { registerUpgradeActionsCompatibility } from '@open-mercato/shared/modules/upgrade-actions-compatibility'
import { GET, metadata, openApi, POST } from '../route'

const request = new Request('https://example.test/api/configs/upgrade-actions')

afterEach(() => registerModules([]))

describe('Configs upgrade actions compatibility route', () => {
  it.each(['GET', 'POST'] as const)('keeps %s deprecated and scoped to configs.manage', (method) => {
    expect(metadata[method]).toEqual({ requireAuth: true, requireFeatures: ['configs.manage'] })
    expect(openApi.methods[method]?.deprecated).toBe(true)
  })

  it('delegates only while the optional module is enabled', async () => {
    const get = jest.fn(async () => Response.json({ actions: [{ id: 'example.setup' }] }))
    const post = jest.fn(async () => Response.json({ status: 'completed' }))
    registerUpgradeActionsCompatibility({
      get,
      post,
      isEnabled: () => true,
      actionsUpToVersion: () => [],
      findUpgradeAction: () => undefined,
      listPendingUpgradeActions: async () => [],
      executeUpgradeAction: async () => { throw new Error('[internal] unused test fixture') },
    })
    registerModules([])
    expect(await (await GET(request)).json()).toMatchObject({ actions: [] })
    expect((await POST(request)).status).toBe(403)
    expect(get).not.toHaveBeenCalled()
    expect(post).not.toHaveBeenCalled()

    registerModules([{ id: 'upgrade_actions', info: { name: 'upgrade_actions' }, apis: [], backendRoutes: [], frontendRoutes: [], subscribers: [], workers: [] } as Module])
    expect(await (await GET(request)).json()).toEqual({ actions: [{ id: 'example.setup' }] })
    expect(await (await POST(request)).json()).toEqual({ status: 'completed' })
    expect(get).toHaveBeenCalledWith(request)
    expect(post).toHaveBeenCalledWith(request)
  })
})
