export const integrationMeta = {
  description: 'Enterprise Performance Monitoring (APM) — superadmin API, RBAC, and Settings UI hydration smoke',
  dependsOnModules: ['apm', 'auth'],
  requiredEnvVars: ['OM_ENABLE_ENTERPRISE_MODULES', 'OM_ENABLE_ENTERPRISE_MODULES_APM'],
}
