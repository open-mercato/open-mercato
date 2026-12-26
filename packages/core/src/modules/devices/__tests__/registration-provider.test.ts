import { createHash } from 'node:crypto'
import { commandRegistry, type CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import type { UserDevice } from '../data/entities'
import '../commands/index'

jest.mock('../events', () => ({ emitDevicesEvent: jest.fn() }))
jest.mock('@open-mercato/shared/lib/commands/helpers', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/commands/helpers'),
  emitCrudSideEffects: jest.fn(),
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (em: { findOne: () => Promise<UserDevice | null> }) => em.findOne(),
}))

const scope = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  organizationId: null,
  userId: '22222222-2222-4222-8222-222222222222',
}
const id = '33333333-3333-4333-8333-333333333333'

function createDeviceStore() {
  let device: UserDevice | null = null
  const em = {
    fork: () => em,
    transactional: (run: (transaction: unknown) => Promise<unknown>) => run(em),
    findOne: async () => device,
    create: (_entity: unknown, fields: Partial<UserDevice>) => ({ id, deletedAt: null, ...fields }),
    persist: (row: UserDevice) => { device = row },
    flush: async () => undefined,
  }
  const ctx = {
    auth: { tenantId: scope.tenantId, sub: scope.userId },
    container: { resolve: (name: string) => name === 'em' ? em : {} },
  } as unknown as CommandRuntimeContext
  const execute = (command: string, input: Record<string, unknown>) => {
    const handler = commandRegistry.get(`devices.user_devices.${command}`)
    if (!handler) throw new Error('[internal] Missing device command')
    return handler.execute({ ...scope, ...input }, ctx)
  }
  return { execute, read: () => device }
}

it('retains the selected provider through registration, a heartbeat and a later token-only update', async () => {
  const { execute, read } = createDeviceStore()
  const registration = { deviceId: 'installation', platform: 'ios' }
  await execute('register', { ...registration, pushProvider: 'apns' })
  expect(read()).toMatchObject({ pushProvider: 'apns', pushToken: null, pushTokenUpdatedAt: null })
  await execute('register', { ...registration, pushProvider: 'expo' })
  await execute('register', registration)
  await execute('update', { id, pushToken: 'replacement' })
  expect(read()).toMatchObject({ pushProvider: 'expo', pushToken: 'replacement', pushTokenUpdatedAt: expect.any(Date) })
})

it.each(['register', 'update'])('retires the old token on a provider-only %s and accepts the delayed replacement', async (command) => {
  const { execute, read } = createDeviceStore()
  const registration = { deviceId: 'installation', platform: 'ios' }
  await execute('register', { ...registration, pushProvider: 'expo', pushToken: 'current' })
  const identity = command === 'register' ? registration : { id }
  const originalVersion = read()?.pushTokenUpdatedAt
  await execute(command, { ...identity, pushProvider: 'expo' })
  expect(read()).toMatchObject({ pushToken: 'current', pushTokenUpdatedAt: originalVersion })
  const expectedPushToken = {
    provider: 'expo',
    hash: createHash('sha256').update('current').digest('hex'),
    updatedAt: originalVersion,
  }
  await execute(command, { ...identity, pushProvider: 'apns' })
  expect(read()).toMatchObject({ pushProvider: 'apns', pushToken: null, pushTokenUpdatedAt: null })
  await execute('update', { id, pushToken: 'replacement' })
  expect(await execute('deactivate', { id, expectedPushToken })).toEqual({ id, deactivated: false })
  expect(read()).toMatchObject({ pushProvider: 'apns', pushToken: 'replacement', pushTokenUpdatedAt: expect.any(Date), deletedAt: null })
})

it('preserves a replacement supplied with the provider and dates an explicit token revocation', async () => {
  const { execute, read } = createDeviceStore()
  await execute('register', { deviceId: 'installation', platform: 'ios', pushProvider: 'expo', pushToken: 'current' })
  await execute('update', { id, pushProvider: 'apns', pushToken: 'replacement' })
  expect(read()).toMatchObject({ pushProvider: 'apns', pushToken: 'replacement', pushTokenUpdatedAt: expect.any(Date) })
  await execute('update', { id, pushToken: null })
  expect(read()).toMatchObject({ pushProvider: 'apns', pushToken: null, pushTokenUpdatedAt: expect.any(Date) })
})
