import React from 'react'

const modelPricingIcon = React.createElement(
  'svg',
  { width: 16, height: 16, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2 },
  React.createElement('path', { d: 'M12 2v20' }),
  React.createElement('path', { d: 'M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6' }),
)

export const metadata = {
  requireAuth: true,
  requireFeatures: ['agent_orchestrator.agents.view'],
  pageTitle: 'Model pricing',
  pageTitleKey: 'agent_orchestrator.nav.modelPricing',
  pageGroup: 'Settings',
  pageGroupKey: 'backend.nav.settings',
  pageOrder: 285,
  icon: modelPricingIcon,
  pageContext: 'settings' as const,
  breadcrumb: [{ label: 'Model pricing', labelKey: 'agent_orchestrator.nav.modelPricing' }],
}

export default metadata
