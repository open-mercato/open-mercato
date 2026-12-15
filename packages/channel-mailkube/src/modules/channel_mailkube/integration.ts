import { buildIntegrationDetailWidgetSpotId, type IntegrationBundle, type IntegrationDefinition } from '@open-mercato/shared/modules/integrations/types'

export const channelMailkubeDetailWidgetSpotId = buildIntegrationDetailWidgetSpotId('channel_mailkube')

export const integration: IntegrationDefinition = {
  id: 'channel_mailkube',
  title: 'Mailkube Email',
  description: 'Send transactional email through Mailkube using the Communications Hub.',
  category: 'communication',
  hub: 'communication_channels',
  providerKey: 'mailkube',
  icon: 'mail',
  docsUrl: 'https://docs.mailkube.com',
  package: '@open-mercato/channel-mailkube',
  version: '0.1.0',
  author: 'Open Mercato Team',
  company: 'Open Mercato',
  license: 'MIT',
  tags: ['email', 'mailkube', 'transactional', 'communication'],
  detailPage: {
    widgetSpotId: channelMailkubeDetailWidgetSpotId,
  },
  apiVersions: [
    {
      id: 'mailkube-mta-v1',
      label: 'Mailkube Email API',
      status: 'stable',
      default: true,
      changelog: 'Initial outbound transactional email adapter.',
    },
  ],
  healthCheck: { service: 'channelMailkubeHealthCheck' },
  credentials: {
    fields: [
      {
        key: 'apiKey',
        label: 'API key',
        type: 'secret',
        required: true,
        helpText: 'Mailkube API key. Each key belongs to one verified sending domain.',
      },
      {
        key: 'fromAddress',
        label: 'From address',
        type: 'text',
        required: true,
        placeholder: 'no-reply@example.com',
        helpText: 'Sender address on the domain the API key belongs to.',
      },
    ],
  },
}

export const integrations: IntegrationDefinition[] = [integration]
export const bundles: IntegrationBundle[] = []
export const bundle: IntegrationBundle | undefined = undefined
