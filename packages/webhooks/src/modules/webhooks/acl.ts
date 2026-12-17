export const features = [
  { id: 'webhooks.view', title: 'View webhooks', module: 'webhooks' },
  { id: 'webhooks.manage', title: 'Manage webhooks', module: 'webhooks', dependsOn: ['webhooks.view'] },
  { id: 'webhooks.secrets', title: 'View and rotate webhook secrets', module: 'webhooks', dependsOn: ['webhooks.manage'] },
  { id: 'webhooks.test', title: 'Test webhooks', module: 'webhooks', dependsOn: ['webhooks.view'] },
]

export default features
