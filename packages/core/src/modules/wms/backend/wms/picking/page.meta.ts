export const metadata = {
  requireAuth: true,
  requireFeatures: ['wms.view'],
  pageTitle: 'Picking',
  pageTitleKey: 'wms.backend.picking.nav.title',
  pageGroup: 'WMS',
  pageGroupKey: 'wms.nav.group',
  pageOrder: 96,
  breadcrumb: [
    { label: 'WMS', labelKey: 'wms.backend.nav.title', href: '/backend/wms' },
    { label: 'Picking', labelKey: 'wms.backend.picking.nav.title' },
  ],
  icon: 'clipboard-list',
} as const
