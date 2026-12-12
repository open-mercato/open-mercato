export const integrationMeta = {
  description: 'Record access seams enforced end-to-end through the env-gated customers record access fixture provider',
  dependsOnModules: ['customers', 'search', 'dashboards'],
  requiredEnvVars: ['OM_ENABLE_TEST_RECORD_ACCESS_FIXTURE'],
}

export default integrationMeta
