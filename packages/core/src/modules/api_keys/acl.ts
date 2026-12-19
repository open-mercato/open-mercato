export const features = [
  { id: 'api_keys.view', title: 'View API keys', module: 'api_keys' },
  { id: 'api_keys.create', title: 'Create API keys', module: 'api_keys', dependsOn: ['api_keys.view'] },
  { id: 'api_keys.delete', title: 'Delete API keys', module: 'api_keys', dependsOn: ['api_keys.view'] },
]

export default features
