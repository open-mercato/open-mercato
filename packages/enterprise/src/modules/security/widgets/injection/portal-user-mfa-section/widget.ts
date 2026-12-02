import type { InjectionWidgetModule } from '@open-mercato/shared/modules/widgets/injection'
import PortalUserMfaSectionWidget from './widget.client'

const widget: InjectionWidgetModule = {
  metadata: {
    id: 'security.injection.portal-user-mfa-section',
    title: 'security.admin.portalMfa.title',
    description: 'Shows a customer user portal MFA status and lets administrators reset it.',
    features: ['security.portal_mfa.reset'],
    requiredModules: ['customer_accounts'],
    priority: 100,
    enabled: true,
  },
  Widget: PortalUserMfaSectionWidget,
}

export default widget
