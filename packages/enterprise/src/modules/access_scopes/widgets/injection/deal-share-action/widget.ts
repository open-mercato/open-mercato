import type { InjectionWidgetModule } from '@open-mercato/shared/modules/widgets/injection'
import { RECORD_SHARES_VIEW_FEATURE } from '../../../lib/recordShareContract'
import DealShareActionWidget from './widget.client'

const widget: InjectionWidgetModule<Record<string, unknown>, Record<string, unknown>> = {
  metadata: {
    id: 'access_scopes.injection.deal-share-action',
    title: 'Share deal',
    description: 'Adds a Share action to the deal detail header that opens the record share dialog (grantee, read or edit, current shares).',
    features: [RECORD_SHARES_VIEW_FEATURE],
    requiredModules: ['customers'],
    priority: 60,
    enabled: true,
  },
  Widget: DealShareActionWidget,
}

export default widget
