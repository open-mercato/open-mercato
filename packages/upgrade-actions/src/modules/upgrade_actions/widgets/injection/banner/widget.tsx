"use client"

import type { InjectionWidgetModule } from '@open-mercato/shared/modules/widgets/injection'
import { UpgradeActionBanner } from '../../../components/UpgradeActionBanner'

type LayoutContext = { canManageUpgradeActions?: boolean }

function UpgradeActionBannerWidget({ context }: { context: LayoutContext }) {
  if (context?.canManageUpgradeActions === false) return null
  return <UpgradeActionBanner />
}

const widget: InjectionWidgetModule<LayoutContext> = {
  metadata: {
    id: 'upgrade_actions.injection.banner',
    title: 'Upgrade action banner',
    features: ['configs.manage'],
  },
  Widget: UpgradeActionBannerWidget,
}

export default widget
