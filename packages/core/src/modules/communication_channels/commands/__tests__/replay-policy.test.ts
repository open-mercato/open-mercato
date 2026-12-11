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
