export const integrationMeta = {
  description: 'Access scopes enterprise integration coverage: per-feature company scope, grants and the organization switcher',
  dependsOnModules: ['access_scopes', 'customers', 'api_keys'],
  requiredEnvVars: ['OM_ENABLE_ENTERPRISE_MODULES', 'OM_ENABLE_ENTERPRISE_MODULES_ACCESS_SCOPES'],
}

export default integrationMeta
