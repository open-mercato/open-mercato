"use client"

import { InjectionSpot } from '../injection/InjectionSpot'

const legacyBannerContext = {}

/** @deprecated Register the optional upgrade_actions module in the app instead. Removal is planned for v0.12 or later. earliest-removal=0.12.0 */
export function UpgradeActionBanner() {
  return <InjectionSpot spotId="backend:upgrade-actions:legacy-banner" context={legacyBannerContext} />
}
