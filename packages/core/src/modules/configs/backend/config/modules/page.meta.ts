import type { PageMetadata } from '@open-mercato/shared/modules/registry'

export const metadata = {
  requireAuth: true,
  requireFeatures: ['configs.modules.view'],
  pageTitle: 'Modules',
  pageTitleKey: 'configs.modules.title',
  pageGroup: 'System',
  pageGroupKey: 'settings.sections.system',
  pageOrder: 1.5,
  icon: 'boxes',
  pageContext: 'settings',
  breadcrumb: [{ label: 'Modules', labelKey: 'configs.modules.title' }],
} as const satisfies PageMetadata
