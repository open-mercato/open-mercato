import {
  buildIntegrationDetailWidgetSpotId,
  type IntegrationBundle,
  type IntegrationDefinition,
} from '@open-mercato/shared/modules/integrations/types'
import { ELEVENLABS_INTEGRATION_ID, ELEVENLABS_POST_CALL_WEBHOOK_EVENTS } from './lib/constants'

export const elevenLabsDetailWidgetSpotId = buildIntegrationDetailWidgetSpotId(ELEVENLABS_INTEGRATION_ID)

export const integration: IntegrationDefinition = {
  id: ELEVENLABS_INTEGRATION_ID,
  title: 'ElevenLabs Voice Agents',
  description: 'Bind ElevenLabs Conversational AI agents to Open Mercato agents and expose Open Mercato tools to them.',
  category: 'communication',
  icon: 'headphones',
  package: '@open-mercato/enterprise-elevenlabs',
  version: '1.0.0',
  author: 'Open Mercato Team',
  license: 'Commercial',
  docsUrl: 'https://elevenlabs.io/docs/conversational-ai/overview',
  tags: ['elevenlabs', 'voice', 'conversational-ai', 'agents', 'enterprise'],
  detailPage: {
    widgetSpotId: elevenLabsDetailWidgetSpotId,
  },
  credentials: {
    fields: [
      {
        key: 'apiKey',
        label: 'ElevenLabs API key',
        labelKey: 'elevenlabs.credentials.apiKey.label',
        type: 'secret',
        required: true,
        helpText: 'Workspace API key with Conversational AI read and write access. Never sent to the browser.',
        helpTextKey: 'elevenlabs.credentials.apiKey.help',
      },
      {
        key: 'region',
        label: 'Data residency region',
        labelKey: 'elevenlabs.credentials.region.label',
        type: 'select',
        required: false,
        helpText: 'Selects the ElevenLabs API host for your workspace residency.',
        helpTextKey: 'elevenlabs.credentials.region.help',
        options: [
          { value: 'default', label: 'Global (api.elevenlabs.io)', labelKey: 'elevenlabs.credentials.region.default' },
          { value: 'us', label: 'United States', labelKey: 'elevenlabs.credentials.region.us' },
          { value: 'eu', label: 'European Union', labelKey: 'elevenlabs.credentials.region.eu' },
          { value: 'in', label: 'India', labelKey: 'elevenlabs.credentials.region.in' },
          { value: 'sg', label: 'Singapore', labelKey: 'elevenlabs.credentials.region.sg' },
        ],
      },
      {
        key: 'postCallWebhookSecret',
        label: 'Post-call webhook secret',
        labelKey: 'elevenlabs.credentials.postCallWebhookSecret.label',
        type: 'secret',
        required: false,
        helpText: 'HMAC secret of the workspace post-call webhook. Filled automatically when Open Mercato creates the webhook from the Agents tab.',
        helpTextKey: 'elevenlabs.credentials.postCallWebhookSecret.help',
        helpDetails: {
          kind: 'webhook_setup',
          title: 'Post-call webhook',
          summary: 'Open Mercato creates and attaches the post-call webhook when you provision an agent. Use these steps only to configure it by hand.',
          endpointPath: '/api/elevenlabs/webhooks/post-call/<route-key>',
          dashboardPathLabel: 'ElevenLabs → Settings → Webhooks',
          steps: [
            'Prefer "Create webhook" in the Agents tab: it registers the webhook and stores its secret here.',
            'To do it by hand, create an HMAC webhook in ElevenLabs pointing at the URL shown in the Agents tab.',
            'Paste the webhook secret ElevenLabs shows once into this field and save.',
          ],
          events: [...ELEVENLABS_POST_CALL_WEBHOOK_EVENTS],
          localDevelopment: {
            tunnelCommand: 'ngrok http 3000',
            publicUrlExample: 'https://example.ngrok.app',
            note: 'Set OM_ELEVENLABS_PUBLIC_BASE_URL to the tunnel URL so provisioned tools and webhooks point at it.',
          },
        },
      },
      {
        key: 'toolSecret',
        label: 'Tool secret',
        labelKey: 'elevenlabs.credentials.toolSecret.label',
        type: 'secret',
        required: false,
        helpText: 'Shared secret ElevenLabs sends with every tool call. Generate one from the Agents tab, then re-provision bindings.',
        helpTextKey: 'elevenlabs.credentials.toolSecret.help',
      },
    ],
  },
  healthCheck: { service: 'elevenLabsHealthCheck' },
}

export const integrations: IntegrationDefinition[] = [integration]
export const bundles: IntegrationBundle[] = []
export const bundle: IntegrationBundle | undefined = undefined
