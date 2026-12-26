export { default } from './channel-deleted'

export const metadata = {
  event: 'communication_channels.channel.requires_reauth',
  persistent: true,
  id: 'calendar_sync:channel-requires-reauth',
}
