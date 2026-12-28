import React from 'react'

const legalEntityIcon = React.createElement(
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
  React.createElement('path', { d: 'M3 21h18' }),
  React.createElement('path', { d: 'M5 21V7l8-4v18' }),
  React.createElement('path', { d: 'M19 21V11l-6-4' }),
  React.createElement('path', { d: 'M9 9v.01' }),
  React.createElement('path', { d: 'M9 13v.01' }),
  React.createElement('path', { d: 'M9 17v.01' }),
)

export const metadata = {
  requireAuth: true,
  requireFeatures: ['directory.legal_entity.manage'],
  pageTitle: 'Legal entity',
  pageTitleKey: 'directory.legalEntity.nav',
  pageGroup: 'Module Configs',
  pageGroupKey: 'settings.sections.moduleConfigs',
  pageOrder: 15,
  icon: legalEntityIcon,
  pageContext: 'settings' as const,
  breadcrumb: [{ label: 'Legal entity', labelKey: 'directory.legalEntity.nav' }],
}

export default metadata
