export const metadata = {
  requireAuth: true,
  requireFeatures: ['agent_orchestrator.agents.author'],
  pageTitle: 'New UI Agent',
  pageTitleKey: 'agent_orchestrator.authoring.createTitle',
  pageGroup: 'Agents',
  pageGroupKey: 'agent_orchestrator.nav.group',
  navHidden: true,
  breadcrumb: [
    { label: 'Agents', labelKey: 'agent_orchestrator.nav.agents', href: '/backend/agents' },
    { label: 'New agent', labelKey: 'agent_orchestrator.authoring.createTitle' },
  ],
}

export default metadata
