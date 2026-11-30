import { createElement } from 'react'
import { Boxes } from 'lucide-react'
import type { PageMetadata } from '@open-mercato/shared/modules/registry'

export const metadata = {
  requireAuth: true,
  requireFeatures: ['configs.system_status.view'],
  pageTitle: 'Modules',
  pageTitleKey: 'configs.modules.title',
  pageGroup: 'System',
  pageGroupKey: 'settings.sections.system',
  pageOrder: 1.5,
  icon: createElement(Boxes, { size: 16, 'aria-hidden': true }),
  pageContext: 'settings',
  breadcrumb: [{ label: 'Modules', labelKey: 'configs.modules.title' }],
} as const satisfies PageMetadata
