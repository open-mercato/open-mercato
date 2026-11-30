"use client"

import { InjectionSpot } from '../injection/InjectionSpot'

const legacyBannerContext = {}

/** @deprecated Register the optional upgrade_actions module in the app instead. */
export function UpgradeActionBanner() {
  return <InjectionSpot spotId="backend:upgrade-actions:legacy-banner" context={legacyBannerContext} />
}
