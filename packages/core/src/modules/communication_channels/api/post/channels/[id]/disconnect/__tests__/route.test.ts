import { CommunicationChannel } from '../../../../../../data/entities'
import { POST } from '../route'

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const userId = '33333333-3333-4333-8333-333333333333'
const channelId = '44444444-4444-4444-8444-444444444444'
const execute = jest.fn()
const afterSuccess = jest.fn()
const guard = jest.fn()
const findChannel = jest.fn()
const em = {}

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: async () => ({ sub: userId, tenantId, orgId: organizationId }),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({
    resolve: (name: string) => {
      if (name === 'em') return { fork: () => em }
      if (name === 'commandBus') return { execute }
      return null
    },
  }),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => findChannel(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string) => key }),
}))

jest.mock('../../../../../../commands/disconnect-channel', () => ({
  COMMUNICATION_CHANNELS_DISCONNECT_CHANNEL_COMMAND_ID: 'communication_channels.channel.disconnect',
}))

jest.mock('../../../../../../lib/route-mutation-guard', () => ({
  validateRouteMutationGuard: (...args: unknown[]) => guard(...args),
}))

function disconnect() {
  return POST(new Request('http://localhost', { method: 'POST' }), { params: { id: channelId } })
}

beforeEach(() => {
  jest.clearAllMocks()
  findChannel.mockResolvedValue({ id: channelId, organizationId, userId, channelType: 'email' })
  guard.mockResolvedValue({ afterSuccess })
})

it('hides unavailable channels from mutation guards and the command bus', async () => {
  findChannel.mockResolvedValueOnce(null)

  expect((await disconnect()).status).toBe(404)
  expect(findChannel).toHaveBeenCalledWith(
    em,
    CommunicationChannel,
    {
      id: channelId,
      tenantId,
      $or: [{ organizationId: { $in: [organizationId] } }, { organizationId: null }],
      userId,
      deletedAt: null,
    },
    { fields: ['id', 'organizationId', 'channelType', 'userId'] },
    { tenantId, organizationId },
  )
  expect(guard).not.toHaveBeenCalled()
  expect(execute).not.toHaveBeenCalled()
})

it('runs the disconnect command in the signed-in owner’s scope', async () => {
  execute.mockResolvedValue({ result: { status: 'disconnected' } })

  expect((await disconnect()).status).toBe(204)
  expect(execute).toHaveBeenCalledWith('communication_channels.channel.disconnect', expect.objectContaining({
    input: { channelId, userId, scope: { tenantId, organizationId } },
  }))
  expect(afterSuccess).toHaveBeenCalledTimes(1)
})

it('treats a repeated disconnect as a successful no-op', async () => {
  execute.mockResolvedValue({ result: { status: 'noop', reason: 'channel is already disconnected' } })

  expect((await disconnect()).status).toBe(204)
  expect(afterSuccess).not.toHaveBeenCalled()
})

it.each([
  { status: 'not_owner', reason: 'channel is not owned by the current user' },
  { status: 'noop', reason: 'channel not found' },
])('uses the same 404 for an unavailable channel ($status)', async (result) => {
  execute.mockResolvedValue({ result })

  expect((await disconnect()).status).toBe(404)
  expect(afterSuccess).not.toHaveBeenCalled()
})

it('runs the mutation guard before dispatching the command', async () => {
  guard.mockResolvedValue({ response: new Response(null, { status: 422 }) })

  expect((await disconnect()).status).toBe(422)
  expect(execute).not.toHaveBeenCalled()
})

it('maps command interceptor rejections to their HTTP status', async () => {
  const { CrudHttpError } = await import('@open-mercato/shared/lib/crud/errors')
  execute.mockRejectedValue(new CrudHttpError(422, { error: 'Blocked by interceptor' }))

  const response = await disconnect()
  expect(response.status).toBe(422)
  expect(await response.json()).toEqual({ error: 'Blocked by interceptor' })
  expect(afterSuccess).not.toHaveBeenCalled()
})
