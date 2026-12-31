import type { ModuleInjectionTable, ModuleInjectionSlot } from '@open-mercato/shared/modules/widgets/injection'

/**
 * Reports module injection table — record-page embed hosts.
 *
 * Embeds render in one full-width "Analytics" section at the bottom of the
 * record page (reports review feedback round 2, D-8). The host modules declare
 * the bottom-of-page spot in their `extension-points.ts` (`reportEmbedHosts`,
 * `placements.bottom`); every one is mapped to
 * `reports.injection.record-embed-host`, which also renders the
 * "Customise analytics" entry point for `reports.embed.manage`.
 *
 * Injection tables are static module files, so this table lists the declared
 * bottom spots; `__tests__/embed-spots.test.ts` reads the customers, sales and
 * catalog declarations and fails when a declared placement is missing here
 * (or a spot here is not declared).
 */
const bottom = (): ModuleInjectionSlot[] => [
  { widgetId: 'reports.injection.record-embed-host', priority: -100 },
]

export const injectionTable: ModuleInjectionTable = {
  'detail:customers.person:footer': bottom(),
  'detail:customers.company:footer': bottom(),
  'detail:customers.deal:footer': bottom(),
  'sales.document.detail.order:details': bottom(),
  'sales.document.detail.quote:details': bottom(),
  'crud-form:catalog.product': bottom(),
}

export default injectionTable
