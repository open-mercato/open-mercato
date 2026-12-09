import type { InjectionWidgetModule } from '@open-mercato/shared/modules/widgets/injection'
import CustomFieldPrivacyIdentifierWidget from './widget.client'

const widget: InjectionWidgetModule<unknown, unknown> = {
  metadata: {
    id: 'data_exit.injection.custom-field-privacy-identifier',
    title: 'GDPR privacy identifier kind',
    description: 'Marks a custom field as a personal identifier searchable by GDPR subject export.',
    features: ['data_exit.subject_export'],
    priority: 40,
    enabled: true,
  },
  Widget: CustomFieldPrivacyIdentifierWidget,
}

export default widget
