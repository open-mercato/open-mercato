import React from 'react'

const costsIcon = React.createElement(
  'svg',
  { width: 16, height: 16, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2 },
  React.createElement('circle', { cx: 8, cy: 8, r: 6 }),
  React.createElement('path', { d: 'M18.09 10.37A6 6 0 1 1 10.34 18' }),
  React.createElement('path', { d: 'M7 6h1v4' }),
)

export const metadata = {
  requireAuth: true,
  requireFeatures: ['agent_orchestrator.agents.view'],
  pageTitle: 'Costs',
  pageTitleKey: 'agent_orchestrator.nav.costs',
  pageGroup: 'Agents',
  pageGroupKey: 'agent_orchestrator.nav.group',
  pagePriority: 70,
  pageOrder: 155,
  icon: costsIcon,
  breadcrumb: [{ label: 'Costs', labelKey: 'agent_orchestrator.nav.costs' }],
}

export default metadata
