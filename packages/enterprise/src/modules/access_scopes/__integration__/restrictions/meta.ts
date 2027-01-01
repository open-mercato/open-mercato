export const integrationMeta = {
  description: 'Access scopes restrictions end to end: supplier-restricted products (test-only fixture binding) and pipeline-restricted deals',
  dependsOnModules: ['access_scopes', 'access_scope_fixtures', 'catalog', 'customers', 'search', 'ai_assistant', 'progress'],
  requiredEnvVars: ['OM_ENABLE_TEST_ACCESS_SCOPES_FIXTURE'],
}

export default integrationMeta
