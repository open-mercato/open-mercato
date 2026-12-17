'use client'

import type { InjectionWidgetModule } from '@open-mercato/shared/modules/widgets/injection'
import { MarketingConsentWithdrawal } from '../../../components/MarketingConsentWithdrawal'

function ProfileMarketingConsent() {
  return (
    <section className="mb-4 rounded-lg border bg-background p-6">
      <MarketingConsentWithdrawal />
    </section>
  )
}

const widgetModule: InjectionWidgetModule = {
  metadata: {
    id: 'auth.injection.profile-marketing-consent',
    title: 'Marketing email consent',
    features: ['security.profile.view'],
  },
  Widget: ProfileMarketingConsent,
}

export default widgetModule
