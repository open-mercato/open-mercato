import type { InjectionWidgetModule } from '@open-mercato/shared/modules/widgets/injection'
import CalendarSyncEditorField from './widget.client'

const widget: InjectionWidgetModule = {
  metadata: {
    id: 'calendar_sync.injection.editor-sync',
    title: 'Calendar sync editor preferences',
    features: ['calendar_sync.connect'],
  },
  Widget: CalendarSyncEditorField as never,
}

export default widget
