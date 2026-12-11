export const features = [
  {
    id: 'database_usage.view',
    title: 'View installation-wide database usage',
    module: 'database_usage',
  },
  {
    id: 'database_usage.refresh',
    title: 'Refresh installation-wide database usage snapshot',
    module: 'database_usage',
    dependsOn: ['database_usage.view'],
  },
  {
    id: 'database_usage.automation',
    title: 'Access installation-wide database usage through API keys and MCP tools',
    module: 'database_usage',
    dependsOn: ['database_usage.view'],
  },
]

export default features
