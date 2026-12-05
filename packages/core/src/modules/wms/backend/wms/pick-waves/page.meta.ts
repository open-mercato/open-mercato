export const metadata = {
  requireAuth: true,
  requireFeatures: ['wms.view'],
  pageTitle: 'Pick waves',
  pageTitleKey: 'wms.backend.pickWaves.nav.title',
  pageGroup: 'WMS',
  pageGroupKey: 'wms.nav.group',
  pageOrder: 94,
  breadcrumb: [
    { label: 'WMS', labelKey: 'wms.backend.nav.title', href: '/backend/wms' },
    { label: 'Pick waves', labelKey: 'wms.backend.pickWaves.nav.title' },
  ],
  icon: 'layers',
} as const
