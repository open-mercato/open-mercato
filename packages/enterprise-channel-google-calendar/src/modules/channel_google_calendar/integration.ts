import {
  buildIntegrationDetailWidgetSpotId,
  type IntegrationBundle,
  type IntegrationDefinition,
} from '@open-mercato/shared/modules/integrations/types'

export const channelGoogleCalendarDetailWidgetSpotId = buildIntegrationDetailWidgetSpotId(
  'channel_google_calendar',
)

export const integration: IntegrationDefinition = {
  id: 'channel_google_calendar',
  title: 'Google Calendar',
  description:
    'Enterprise two-way Google Calendar sync with Google Meet link creation and real-time webhook push notifications. Reuses Gmail OAuth client credentials when left blank.',
  category: 'communication',
  hub: 'communication_channels',
  providerKey: 'google_calendar',
  icon: 'calendar',
  docsUrl: 'https://developers.google.com/calendar/api',
  package: '@open-mercato/enterprise-channel-google-calendar',
  version: '0.11.0',
  author: 'Open Mercato Team',
  company: 'Open Mercato',
  license: 'SEE LICENSE IN LICENSE.md',
  tags: ['calendar', 'google-calendar', 'google-meet', 'oauth2', 'enterprise'],
  defaultState: { isEnabled: true },
  detailPage: {
    widgetSpotId: channelGoogleCalendarDetailWidgetSpotId,
  },
  apiVersions: [
    {
      id: 'v3',
      label: 'Google Calendar API v3',
      status: 'stable',
      default: true,
      changelog: 'Google Calendar API v3 with syncToken incremental sync, Meet links, and push watch channels.',
    },
  ],
  credentials: {
    fields: [
      {
        key: 'clientId',
        label: 'OAuth Client ID (optional — falls back to Gmail)',
        type: 'text',
        required: false,
        placeholder: '1234567890-abcdef.apps.googleusercontent.com',
        helpTextKey: 'channel_google_calendar.credentials.clientId.helpText',
        helpText:
          'Leave blank to reuse your configured Gmail Google Cloud OAuth Client ID. Add <yourdomain>/api/communication_channels/oauth/google_calendar/callback as an Authorized Redirect URI.',
      },
      {
        key: 'clientSecret',
        label: 'OAuth Client Secret (optional — falls back to Gmail)',
        type: 'secret',
        required: false,
        helpText: 'Paired with the Client ID above. Stored encrypted at rest.',
      },
    ],
  },
  healthCheck: { service: 'channelGoogleCalendarHealthCheck' },
}

export const integrations: IntegrationDefinition[] = [integration]
export const bundles: IntegrationBundle[] = []
export const bundle: IntegrationBundle | undefined = undefined
