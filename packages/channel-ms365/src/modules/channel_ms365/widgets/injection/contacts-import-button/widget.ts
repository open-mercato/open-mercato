import type { InjectionWidgetModule } from '@open-mercato/shared/modules/widgets/injection'
import ContactsImportButtonWidget from './widget.client'

const widget: InjectionWidgetModule<Record<string, unknown>, Record<string, unknown>> = {
  metadata: {
    id: 'channel_ms365.injection.contacts-import-button',
    title: 'Import from Outlook',
    description: 'Opens the Microsoft 365 contacts import review page from the People list toolbar.',
    features: [
      'channel_ms365.contacts.import',
      'customers.people.manage',
      'customers.people.view',
      'customers.companies.view',
    ],
    priority: 60,
    enabled: true,
  },
  Widget: ContactsImportButtonWidget,
}

export default widget
