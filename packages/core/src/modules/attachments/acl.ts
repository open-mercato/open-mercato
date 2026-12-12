export const features = [
  { id: 'attachments.view', title: 'View attachments', module: 'attachments' },
  { id: 'attachments.manage', title: 'Manage attachments', module: 'attachments', dependsOn: ['attachments.view'] },
]

export default features
