export const integrationMeta = {
  dependsOnModules: ['integrations', 'storage_s3'],
  requiredEnvVars: ['OM_ENABLE_STORAGE_S3'],
  requiredAnyEnvVars: ['LOCALSTACK_PORT', 'LOCALSTACK_S3_ACCESS_KEY_ID'],
}
