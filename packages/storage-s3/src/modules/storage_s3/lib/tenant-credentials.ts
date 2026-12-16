import { tenantS3CredentialsSchema } from '../data/validators'
import type { S3DriverConfig } from './s3-driver'

export function buildTenantS3DriverConfig(
  credentials: Record<string, unknown>,
  scope: { organizationId: string; tenantId: string },
): S3DriverConfig | null {
  const parsed = tenantS3CredentialsSchema.safeParse(credentials)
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
    ...scope,
    credentialSource: 'tenant_integration',
  }
}
