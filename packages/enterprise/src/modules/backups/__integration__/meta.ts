export const integrationMeta = {
  description: 'Admin-panel Backups — schedule, run now, verify, resume, and status UI',
  dependsOnModules: ['backups', 'scheduler', 'auth'],
  requiredEnvVars: ['OM_ENABLE_ENTERPRISE_MODULES', 'OM_ENABLE_ENTERPRISE_MODULES_BACKUPS'],
}
