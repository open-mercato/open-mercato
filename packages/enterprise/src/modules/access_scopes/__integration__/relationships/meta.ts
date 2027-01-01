export const integrationMeta = {
  description: 'Access scopes relationship rules end to end: visibility policies, teams, reporting hierarchy, record assignments (test-only fixture binding) and the admin pages',
  dependsOnModules: ['access_scopes', 'access_scope_fixtures', 'catalog', 'customers', 'search', 'staff'],
  requiredEnvVars: ['OM_ENABLE_TEST_ACCESS_SCOPES_FIXTURE'],
}

export default integrationMeta
