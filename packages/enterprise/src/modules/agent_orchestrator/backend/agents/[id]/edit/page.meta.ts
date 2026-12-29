export const metadata = {
  requireAuth: true,
  requireFeatures: ['agent_orchestrator.agents.author'],
  pageTitle: 'Edit UI Agent',
  pageTitleKey: 'agent_orchestrator.authoring.editTitle',
  pageGroup: 'Agents',
  pageGroupKey: 'agent_orchestrator.nav.group',
  navHidden: true,
  breadcrumb: [
    { label: 'Agents', labelKey: 'agent_orchestrator.nav.agents', href: '/backend/agents' },
    { label: 'Edit agent', labelKey: 'agent_orchestrator.authoring.editTitle' },
  ],
}

export default metadata
