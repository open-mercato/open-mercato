export const metadata = {
  id: 'channel_gmail',
  requires: ['communication_channels', 'integrations'],
  title: 'Gmail Email Channel',
  description:
    'Connect per-user Gmail accounts via OAuth2. Outbound via gmail.users.messages.send; inbound via History API polling. Pairs with the Communications Hub.',
}
