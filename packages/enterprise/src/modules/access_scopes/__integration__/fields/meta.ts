export const integrationMeta = {
  description: 'Access scopes field access end to end: masked, hidden and read-only deal fields in list, detail, export, search and timeline, per-company reveal, query denial, write checks and the mask round trip, audit history masking, the reveal endpoint and the reveal action on masked values',
  dependsOnModules: ['access_scopes', 'access_scope_fixtures', 'customers', 'search', 'audit_logs'],
  requiredEnvVars: ['OM_ENABLE_ENTERPRISE_MODULES', 'OM_ENABLE_ENTERPRISE_MODULES_ACCESS_SCOPES', 'OM_ENABLE_TEST_ACCESS_SCOPES_FIXTURE'],
}

export default integrationMeta
