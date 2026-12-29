import React from 'react'

const privacyRetentionIcon = React.createElement(
  'svg',
  {
    width: 16,
    height: 16,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 2,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
  },
  React.createElement('circle', { cx: 12, cy: 12, r: 9 }),
  React.createElement('polyline', { points: '12 7 12 12 15 15' }),
)

export const metadata = {
  requireAuth: true,
  requireFeatures: ['privacy.retention.manage'],
  pageTitle: 'Data retention',
  pageTitleKey: 'privacy.retention.title',
  pageGroup: 'Data & compliance',
  pageGroupKey: 'data_exit.settings.section',
  pageOrder: 906,
  icon: privacyRetentionIcon,
  pageContext: 'settings' as const,
  breadcrumb: [{ label: 'Data retention', labelKey: 'privacy.retention.title' }],
}
