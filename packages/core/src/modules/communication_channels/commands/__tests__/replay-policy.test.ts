import { asValue, createContainer, InjectionMode } from 'awilix'
import { CommandBus, commandRegistry, registerCommand } from '@open-mercato/shared/lib/commands'
import deleteChannelCommand from '../delete-channel'
import adminDeleteChannelCommand from '../admin-delete-channel'
import reassignConversationCommand from '../reassign-conversation'
import disconnectChannelCommand from '../disconnect-channel'

it.each([
  [deleteChannelCommand, ['communication_channels.connect_user_channel']],
  [adminDeleteChannelCommand, ['communication_channels.admin']],
  [reassignConversationCommand, ['communication_channels.assign']],
  [disconnectChannelCommand, ['communication_channels.connect_user_channel']],
] as const)('declares the historical replay policy for %s', (command, features) => {
  expect(command.requiredFeatures).toEqual(features)
})

it('replays an old channel deletion while authorized and denies it after revocation', async () => {
  let allowed = true
  const undo = jest.fn(async () => undefined)
  const execute = jest.fn(async () => ({ ok: true }))
  const claimForUndo = jest.fn(async () => true)
  const claimForRedo = jest.fn(async () => true)
  const userHasAllFeatures = jest.fn(async () => allowed)
  commandRegistry.clear()
  registerCommand({
    ...deleteChannelCommand,
    prepare: undefined,
    captureBefore: undefined,
    captureAfter: undefined,
    redo: undefined,
    buildLog: () => ({ resourceKind: 'communication_channels.channel', resourceId: 'channel-1' }),
    execute,
    undo,
  })
  const logEntry = {
    id: 'old-log',
    commandId: deleteChannelCommand.id,
    commandPayload: { __redoInput: { id: 'channel-1' } },
    contextJson: null,
    tenantId: 'tenant-1',
    organizationId: 'org-1',
  }
  const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
  container.register({
    actionLogService: asValue({
      findByUndoToken: jest.fn(async () => logEntry),
      claimForUndo,
      claimForRedo,
      releaseRedoClaim: jest.fn(async () => true),
      markUndone: jest.fn(),
      log: jest.fn(),
    }),
    rbacService: asValue({ userHasAllFeatures }),
  })
  const ctx = {
    container,
    auth: { sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' },
    selectedOrganizationId: 'org-1',
    organizationScope: null,
    organizationIds: null,
  }
  const bus = new CommandBus()
  await bus.undo('old-token', ctx)
  await bus.execute(deleteChannelCommand.id, { input: {}, ctx, redoLogEntry: logEntry })
  expect(undo).toHaveBeenCalledTimes(1)
  expect(execute).toHaveBeenCalledTimes(1)

  allowed = false
  await expect(bus.undo('old-token', ctx)).rejects.toMatchObject({ status: 403 })
  await expect(bus.execute(deleteChannelCommand.id, { input: {}, ctx, redoLogEntry: logEntry }))
    .rejects.toMatchObject({ status: 403 })
  expect(claimForUndo).toHaveBeenCalledTimes(1)
  expect(claimForRedo).toHaveBeenCalledTimes(1)
  expect(undo).toHaveBeenCalledTimes(1)
  expect(execute).toHaveBeenCalledTimes(1)
})
