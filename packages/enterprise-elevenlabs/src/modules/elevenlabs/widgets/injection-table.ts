import type { ModuleInjectionTable } from '@open-mercato/shared/modules/widgets/injection'
import { elevenLabsDetailWidgetSpotId } from '../integration'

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
}

export default injectionTable
