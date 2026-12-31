import type { InjectionWidgetModule } from '@open-mercato/shared/modules/widgets/injection'
import RecordEmbedHostWidget from './widget.client'

/**
 * Record-page embeds: the "Analytics" section in each host's bottom-of-page
 * spot (spec F17, record-page embeds spec, review feedback round 2 D-8). Loads the spot's embeds in one batched call to
 * `GET /api/reports/embeds/render`, evaluates visibility conditions on the
 * loaded record, and renders lazy cards (run on scroll-in / expand, in the
 * `interactive` tier). Users with `reports.embed.manage` get the
 * "Customise analytics" configurator here.
 *
 * Hosts are declared by modules in `extension-points.ts`
 * (`reportEmbedHosts`, `placements.bottom`).
 */
const widget: InjectionWidgetModule<Record<string, unknown>, Record<string, unknown>> = {
  metadata: {
    id: 'reports.injection.record-embed-host',
    title: 'Reports record embed host',
    description:
      'Renders the reports / dashboards configured for the current record page in an "Analytics" section at the bottom, with the in-page "Customise analytics" configurator.',
    features: ['reports.view'],
    priority: 100,
    enabled: true,
  },
  Widget: RecordEmbedHostWidget,
}

export default widget
