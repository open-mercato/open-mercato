export const integrationMeta = {
  description: 'Access scopes record sharing end to end: user, team and role shares under restricted visibility, anti-escalation, ownership transfer, the Shared with me filter, notifications and the share dialog',
  dependsOnModules: ['access_scopes', 'customers', 'search', 'staff', 'notifications'],
  requiredEnvVars: ['OM_ENABLE_ENTERPRISE_MODULES', 'OM_ENABLE_ENTERPRISE_MODULES_ACCESS_SCOPES'],
}

export default integrationMeta
