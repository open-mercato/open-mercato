import type { InjectionWidgetModule } from '@open-mercato/shared/modules/widgets/injection'
import PortalMfaGraceNoticeWidget from './widget.client'

const widget: InjectionWidgetModule = {
  metadata: {
    id: 'security.injection.portal-mfa-grace-notice',
    title: 'security.portal.grace.widgetTitle',
    description: 'Warns portal users who must set up two-step verification before the enforcement deadline.',
    priority: 100,
    enabled: true,
  },
  Widget: PortalMfaGraceNoticeWidget,
}

export default widget
