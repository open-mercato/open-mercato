export const metadata = {
  id: 'channel_ms365',
  requires: ['communication_channels', 'integrations', 'progress'],
  optionalRequires: ['customers', 'scheduler'],
  title: 'Microsoft 365 Email Channel',
  description:
    'Connect per-user Microsoft 365 / Exchange Online mailboxes via Entra ID OAuth2. Outbound and inbound go through Microsoft Graph (Inbox delta polling). Pairs with the Communications Hub.',
}
