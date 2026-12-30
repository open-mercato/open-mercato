import { getCurrentCacheTenant, runWithCacheTenant } from '@open-mercato/shared/lib/cache/worker-tenant'

const mockGatewayHandle = jest.fn()

jest.mock('../workers/discord-gateway', () => ({
  __esModule: true,
  CHANNEL_DISCORD_GATEWAY_QUEUE: 'channel_discord_gateway',
  default: (...args: unknown[]) => mockGatewayHandle(...args),
}))

import { createDiscordGatewayWorkerHandler } from '../cli'

const TENANT_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const TENANT_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

describe('createDiscordGatewayWorkerHandler', () => {
  beforeEach(() => {
    mockGatewayHandle.mockReset()
  })

  it('binds normalized lowercase cache tenant when payload.tenantId is present and clears ambient tenant otherwise', async () => {
    const observed: Array<string | null> = []
    mockGatewayHandle.mockImplementation(async () => {
      observed.push(getCurrentCacheTenant())
    })

    const handler = createDiscordGatewayWorkerHandler({
      resolve: jest.fn() as never,
    })

    await runWithCacheTenant(TENANT_A, async () => {
      await handler({ payload: { tenantId: ` ${TENANT_B.toUpperCase()} `, reason: 'startup' } })
      await handler({ payload: { reason: 'refresh' } })
      await handler({ payload: { reason: 'refresh' }, metadata: { _tenant: TENANT_B } })
      await handler({ payload: { tenantId: TENANT_B }, metadata: { tenantId: TENANT_A } })
      expect(getCurrentCacheTenant()).toBe(TENANT_A)
    })

    expect(observed).toEqual([TENANT_B, null, null, null])
    expect(getCurrentCacheTenant()).toBeNull()
  })
})
