export const features = [
  { id: 'dashboards.view', title: 'View dashboard', module: 'dashboards' },
  { id: 'dashboards.configure', title: 'Customize dashboard layout', module: 'dashboards' },
  { id: 'dashboards.admin.assign-widgets', title: 'Manage dashboard widget availability', module: 'dashboards' },
  { id: 'analytics.view', title: 'View analytics widgets', module: 'dashboards' },
  {
    id: 'dashboards.insights.view',
    title: 'View AI insights digest',
    module: 'dashboards',
    dependsOn: ['dashboards.view'],
  },
  {
    id: 'dashboards.catalog.view',
    title: 'Browse analytics catalog',
    module: 'dashboards',
    dependsOn: ['dashboards.view'],
  },
  {
    id: 'dashboards.views.share',
    title: 'Share dashboard views',
    module: 'dashboards',
    dependsOn: ['dashboards.view'],
  },
  {
    id: 'dashboards.views.share-organization',
    title: 'Share dashboard views with the whole organization',
    module: 'dashboards',
    dependsOn: ['dashboards.views.share'],
  },
  {
    id: 'dashboards.views.set-default',
    title: 'Set shared dashboard views as recipient defaults',
    module: 'dashboards',
    dependsOn: ['dashboards.views.share'],
  },
]

export default features
