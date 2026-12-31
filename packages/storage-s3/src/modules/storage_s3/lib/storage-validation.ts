import type { AttachmentStorageValidationContext } from '@open-mercato/core/modules/attachments/lib/drivers'
<<<<<<< HEAD
import { s3StorageConfigurationSchema } from '../data/validators'
=======
import {
  isAmbientAuthAllowed,
  isBucketAllowedForOperatorCredentials,
  isEndpointAllowedForOperatorCredentials,
  readAllowedCredentialPrefixes,
} from '@open-mercato/shared/lib/storage/storage-host'
import { s3StorageConfigurationSchema, tenantS3AuthenticationSchema } from '../data/validators'
>>>>>>> c97ee4f9e0 (fix(storage_s3): restrict operator AWS identity and bucket overrides on partitions (#14414))
import { assertStaticallySafeS3Endpoint } from './endpoint-safety'

export type S3StorageValidationContext = AttachmentStorageValidationContext & {
  readonly operatorDefaultBucket?: string
  readonly operatorDefaultEndpoint?: string
  readonly env?: Record<string, string | undefined>
}

export function validateS3StorageConfiguration(context: S3StorageValidationContext): boolean {
  const env = context.env ?? process.env
  const parsed = s3StorageConfigurationSchema.safeParse(context.config)
  if (!parsed.success) return false
  const config = parsed.data
<<<<<<< HEAD
  const hasAccessKey = Boolean(config.accessKeyId)
  const hasSecretKey = Boolean(config.secretAccessKey)
  if (hasAccessKey !== hasSecretKey) return false
=======
  if (config.credentialSource === 'tenant_integration') {
    if (
      config.credentialsEnvPrefix !== undefined
      || config.authMode === 'ambient'
      || !tenantS3AuthenticationSchema.safeParse(config).success
    ) {
      return false
    }
  }
  const hasRawAccessKey = config.accessKeyId !== undefined
  const hasRawSecretKey = config.secretAccessKey !== undefined
  const hasAccessKey = typeof config.accessKeyId === 'string' && config.accessKeyId.trim().length > 0
  const hasSecretKey = typeof config.secretAccessKey === 'string' && config.secretAccessKey.trim().length > 0
  if (hasRawAccessKey !== hasRawSecretKey || hasAccessKey !== hasSecretKey) return false
  if ((hasRawAccessKey && !hasAccessKey) || (hasRawSecretKey && !hasSecretKey)) return false
>>>>>>> c97ee4f9e0 (fix(storage_s3): restrict operator AWS identity and bucket overrides on partitions (#14414))
  if (config.credentialsEnvPrefix && (hasAccessKey || hasSecretKey || config.sessionToken)) return false
  if (config.authMode === 'ambient' && (hasAccessKey || config.credentialsEnvPrefix || config.sessionToken)) return false
  if (config.sessionToken && !hasAccessKey) return false
  if (Boolean(config.tenantId) !== Boolean(config.organizationId)) return false
  if (context.scope && (
    (config.tenantId != null && config.tenantId !== context.scope.tenantId)
    || (config.organizationId != null && config.organizationId !== context.scope.organizationId)
  )) return false
  try {
    assertStaticallySafeS3Endpoint(config.endpoint)
  } catch {
    return false
  }

  const isScoped = Boolean(context.scope || config.tenantId || config.organizationId)
  const isOperatorAuthorized = config.credentialSource === 'operator'
  const bucketPolicyOptions = { defaultBucket: context.operatorDefaultBucket }
  const endpointPolicyOptions = { defaultEndpoint: context.operatorDefaultEndpoint }

  if (config.credentialsEnvPrefix) {
    const prefix = config.credentialsEnvPrefix.trim()
    if (isScoped && !isOperatorAuthorized) {
      if (!readAllowedCredentialPrefixes('s3', env).includes(prefix)) {
        return false
      }
      if (config.bucket && !isBucketAllowedForOperatorCredentials('s3', config.bucket, env, bucketPolicyOptions)) {
        return false
      }
      if (config.endpoint && !isEndpointAllowedForOperatorCredentials('s3', config.endpoint, env, endpointPolicyOptions)) {
        return false
      }
    }
    if (
      !env[`${prefix}_ACCESS_KEY_ID`]?.trim()
      || !env[`${prefix}_SECRET_ACCESS_KEY`]?.trim()
    ) {
      return false
    }
  }

  if (config.authMode === 'ambient' && isScoped && !isOperatorAuthorized) {
    if (!isAmbientAuthAllowed('s3', env)) return false
    if (config.bucket && !isBucketAllowedForOperatorCredentials('s3', config.bucket, env, bucketPolicyOptions)) {
      return false
    }
    if (config.endpoint && !isEndpointAllowedForOperatorCredentials('s3', config.endpoint, env, endpointPolicyOptions)) {
      return false
    }
  }

  if (context.stage === 'resolved') {
    if (!config.bucket) return false
    if (config.authMode === 'access_keys' && !hasAccessKey && !config.credentialsEnvPrefix) return false
    if (isScoped && !isOperatorAuthorized && !hasAccessKey && !config.credentialsEnvPrefix) {
      if (
        !isAmbientAuthAllowed('s3', env)
        || !isBucketAllowedForOperatorCredentials('s3', config.bucket, env, bucketPolicyOptions)
        || (config.endpoint && !isEndpointAllowedForOperatorCredentials('s3', config.endpoint, env, endpointPolicyOptions))
      ) {
        return false
      }
    }
  }
  return true
}
