import type { ModuleInjectionTable } from '@open-mercato/shared/modules/widgets/injection'
import { elevenLabsDetailWidgetSpotId } from '../integration'

/**
 * Customer tabs use the documented per-entity detail spots (`detail:customers.person:tabs`,
 * `detail:customers.company:tabs`). Soft-optional: without `customers` the spots never render.
 */
const customerConversationsTab = {
  widgetId: 'elevenlabs.injection.customer-conversations',
  kind: 'tab',
  groupId: 'elevenlabs-conversations',
  groupLabel: 'elevenlabs.customerWidget.title',
  icon: 'phone-call',
  priority: -20,
} as const

export const injectionTable: ModuleInjectionTable = {
  [elevenLabsDetailWidgetSpotId]: [
    {
      widgetId: 'elevenlabs.injection.agents',
      kind: 'tab',
      groupLabel: 'elevenlabs.agents.tab',
      priority: 100,
    },
  ],
  'agent_orchestrator.agent.detail:tabs': [
    {
      widgetId: 'elevenlabs.injection.voice-tab',
      kind: 'tab',
      groupId: 'elevenlabs-voice',
      groupLabel: 'elevenlabs.voiceTab.label',
      priority: 50,
    },
  ],
  'workflows.instance.step:deferred-agent': [
    {
      widgetId: 'elevenlabs.injection.workflow-call-status',
      priority: 50,
    },
  ],
  'detail:customers.person:tabs': [customerConversationsTab],
  'detail:customers.company:tabs': [customerConversationsTab],
}

export default injectionTable
