import { tenantS3CredentialsSchema } from '../data/validators'
import type { StorageProviderRequestContext } from '@open-mercato/core/modules/attachments/lib/storage-provider-http'
import type { CredentialsService } from '@open-mercato/core/modules/integrations/lib/credentials-service'
import { S3StorageDriver, type S3DriverConfig } from './s3-driver'

export function buildTenantS3DriverConfig(
  credentials: Record<string, unknown>,
  scope: { organizationId: string; tenantId: string },
  partitionBucket?: unknown,
): S3DriverConfig | null {
  const parsed = tenantS3CredentialsSchema.safeParse({
    ...credentials,
    bucket: credentials.bucket ?? partitionBucket,
    region: credentials.region ?? 'us-east-1',
  })
  if (!parsed.success) return null
  const data = parsed.data
  return {
    bucket: data.bucket,
    region: data.region,
    accessKeyId: data.accessKeyId,
    secretAccessKey: data.secretAccessKey,
    ...(data.authMode !== undefined ? { authMode: data.authMode } : {}),
    ...(data.sessionToken !== undefined ? { sessionToken: data.sessionToken } : {}),
    ...(data.endpoint !== undefined ? { endpoint: data.endpoint } : {}),
    ...(data.forcePathStyle !== undefined ? { forcePathStyle: data.forcePathStyle } : {}),
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
    credentialSource: 'tenant_integration',
  }
}

export async function resolveTenantS3Driver(
  context: Pick<StorageProviderRequestContext, 'container' | 'scope'>,
): Promise<S3StorageDriver | null> {
  const service = context.container.resolve<CredentialsService>('integrationCredentialsService')
  const credentials = await service.resolve('storage_s3', context.scope)
  if (!credentials) return null
  const config = buildTenantS3DriverConfig(credentials, context.scope)
  return config ? new S3StorageDriver(config) : null
}
