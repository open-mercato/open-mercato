/**
 * Marketing Automation module entry point.
 *
 * Exposes module metadata and eagerly registers typed event declarations.
 */
import './events.js'

import type { ModuleInfo } from '@open-mercato/shared/modules/registry'

export const metadata: ModuleInfo = {
  name: 'marketing_automation',
  title: 'Marketing Automation',
  description: 'Visual marketing campaigns: triggers, audience conditions and delayed action chains',
  version: '0.1.0',
  /**
   * HARD: without these the module cannot function at all.
   *
   * `customers` owns the person this module sends to, `customer_accounts` the portal session the preference
   * centre runs on, `business_rules` the condition language every audience is written in.
   */
  requires: ['customers', 'customer_accounts', 'business_rules'],
  /**
   * SOFT: used where present, degraded where not — and every reader keeps that promise; scheduler
   * registration is already guarded and best-effort regardless of whether either is installed.
   *
   * Marketing enriches campaigns with purchase history when `sales` is there and with live product
   * classification when `catalog` is. Neither is needed to send a welcome sequence, run lead scoring, survey
   * somebody or write a birthday campaign, which is the whole point: an installation shaped as a CRM rather
   * than a shop could not previously enable this module at all. `lib/capabilities.ts` is the probe, and the
   * tests that keep its reader list complete land alongside it.
   */
  optionalRequires: ['sales', 'catalog', 'scheduler'],
}
