export const features = [
  { id: 'attachments.view', title: 'View attachments', module: 'attachments' },
  { id: 'attachments.manage', title: 'Manage attachments', module: 'attachments', dependsOn: ['attachments.view'] },
  { id: 'storage_providers.view', title: 'View storage providers', module: 'attachments' },
  { id: 'storage_providers.manage', title: 'Manage storage providers', module: 'attachments', dependsOn: ['storage_providers.view'] },
]

export default features
