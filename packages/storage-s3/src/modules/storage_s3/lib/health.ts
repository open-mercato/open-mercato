import { S3Client, HeadBucketCommand } from '@aws-sdk/client-s3'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { tenantS3CredentialsSchema } from '../data/validators'
import { assertSafeS3Endpoint, createSafeS3RequestHandler, UnsafeS3EndpointError } from './endpoint-safety'

export const s3HealthCheck = {
  async check(credentials: Record<string, unknown>): Promise<{
    status: 'healthy' | 'unhealthy'
    message: string
    details: Record<string, unknown>
    checkedAt: Date
  }> {
    const checkedAt = new Date()
    const parsed = tenantS3CredentialsSchema.safeParse(credentials)
    if (!parsed.success) {
      const { t } = await resolveTranslations()
      return {
        status: 'unhealthy',
        message: t('storage_s3.errors.explicitCredentialsRequired'),
        details: {},
        checkedAt,
      }
    }

    const cfg = parsed.data
    const credentialConfig = {
      accessKeyId: cfg.accessKeyId,
      secretAccessKey: cfg.secretAccessKey,
      ...(cfg.sessionToken ? { sessionToken: cfg.sessionToken } : {}),
    }

    try {
      await assertSafeS3Endpoint(cfg.endpoint)
    } catch (err: unknown) {
      const { t } = await resolveTranslations()
      const reason = err instanceof UnsafeS3EndpointError ? err.reason : undefined
      reportTelemetryError(new Error('[internal] S3 health check rejected the configured endpoint'), {
        module: 'storage_s3',
        code: 'storage_s3.health_endpoint_rejected',
      })
      return {
        status: 'unhealthy',
        message: t('storage_s3.errors.healthProbeFailed'),
        details: {
          ...(typeof reason === 'string' ? { reason } : {}),
        },
        checkedAt,
      }
    }

    const requestHandler = createSafeS3RequestHandler(cfg.endpoint)
    const client = new S3Client({
      region: cfg.region ?? 'us-east-1',
      endpoint: cfg.endpoint,
      forcePathStyle: cfg.forcePathStyle ?? false,
      credentials: credentialConfig,
      ...(requestHandler ? { requestHandler } : {}),
    })

    try {
      await client.send(new HeadBucketCommand({ Bucket: cfg.bucket }))
      return {
        status: 'healthy',
        message: `Connected to bucket "${cfg.bucket}" in region "${cfg.region}".`,
        details: {
          bucket: cfg.bucket,
          region: cfg.region,
          endpoint: cfg.endpoint ?? '(AWS default)',
        },
        checkedAt,
      }
    } catch {
      const { t } = await resolveTranslations()
      reportTelemetryError(new Error('[internal] S3 health probe failed'), {
        module: 'storage_s3',
        code: 'storage_s3.health_probe_failed',
      })
      return {
        status: 'unhealthy',
        message: t('storage_s3.errors.healthProbeFailed'),
        details: { bucket: cfg.bucket, region: cfg.region },
        checkedAt,
      }
    } finally {
      client.destroy?.()
    }
  },
}
