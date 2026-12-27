"use client"

import type { InjectionWidgetModule } from '@open-mercato/shared/modules/widgets/injection'
import { UpgradeActionBanner } from '../../../components/UpgradeActionBanner'

function UpgradeActionBannerWidget() {
  return <UpgradeActionBanner />
}

const widget: InjectionWidgetModule = {
  metadata: {
    id: 'upgrade_actions.injection.banner',
    title: 'Upgrade action banner',
    features: ['configs.manage'],
  },
  Widget: UpgradeActionBannerWidget,
}

export default widget
