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
}

export default injectionTable
