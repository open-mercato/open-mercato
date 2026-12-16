import type { MutationGuard } from '@open-mercato/shared/lib/crud/mutation-guard-registry'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getRequestScopeContainer } from '@open-mercato/shared/lib/di/request-scope'
import {
  ENCRYPTION_UNAVAILABLE_CODE,
  isEncryptionUnavailableError,
} from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  MASKED_SECRET_VALUE,
  MaskedSecretDestinationChangedError,
  mergeMaskedSecretCredentials,
} from '@open-mercato/core/modules/integrations/lib/credentials-masking'
import {
  isCredentialsEncryptionUnavailableError,
  isCredentialsSealedWhileDisabledError,
  isCredentialsUndecryptableError,
} from '@open-mercato/core/modules/integrations/lib/credentials-service'
import { integration } from '../integration'
import { tenantS3CredentialsSchema } from './validators'

export const guards: MutationGuard[] = [{
  id: 'storage_s3.explicit-tenant-credentials',
  targetEntity: 'integrations.integration',
  operations: ['update'],
  async validate(input) {
    if (input.resourceId !== 'storage_s3' || input.requestMethod !== 'PUT') return { ok: true }
    const payload = input.mutationPayload
    if (!payload || !Object.prototype.hasOwnProperty.call(payload, 'credentials')) return { ok: true }
    const { t } = await resolveTranslations()
    const reject = () => ({
      ok: false as const,
      status: 422,
      message: t('storage_s3.errors.explicitCredentialsRequired'),
    })
    const credentials = payload.credentials
    if (!credentials || typeof credentials !== 'object' || Array.isArray(credentials)) return reject()
    const incoming = credentials as Record<string, unknown>
    const unchangedSecretFields = Array.isArray(payload.unchangedSecretFields)
      ? payload.unchangedSecretFields.filter((field): field is string => typeof field === 'string')
      : []
    let effective = incoming
    if (Object.values(incoming).includes(MASKED_SECRET_VALUE) || unchangedSecretFields.length > 0) {
      if (!input.organizationId) return reject()
      const activeContainer = getRequestScopeContainer()
      const createdContainer = activeContainer ? null : await createRequestContainer()
      const container = activeContainer ?? createdContainer!
      let existing: Record<string, unknown> | null = null
      try {
        const service = (container as { resolve: (name: string) => unknown }).resolve('integrationCredentialsService') as {
          resolve(id: string, scope: { tenantId: string; organizationId: string }): Promise<Record<string, unknown> | null>
        }
        try {
          existing = await service.resolve('storage_s3', {
            tenantId: input.tenantId,
            organizationId: input.organizationId,
          })
        } catch (error) {
          if (isCredentialsSealedWhileDisabledError(error)) {
            existing = null
          } else if (isCredentialsUndecryptableError(error)) {
            reportTelemetryError(error, {
              module: 'storage_s3',
              code: 'storage_s3.credentials_undecryptable',
              attributes: { tenantId: input.tenantId },
            })
            return {
              ok: false,
              status: 409,
              body: {
                error: t(
                  'storage_s3.errors.credentialsUndecryptable',
                  'Stored S3 credentials cannot be opened. Re-enter them in the integration settings.',
                ),
                code: 'CREDENTIALS_UNDECRYPTABLE',
              },
            }
          } else if (isCredentialsEncryptionUnavailableError(error) || isEncryptionUnavailableError(error)) {
            reportTelemetryError(error, {
              module: 'storage_s3',
              code: 'storage_s3.credentials_unavailable',
              attributes: { tenantId: input.tenantId },
            })
            return {
              ok: false,
              status: 503,
              body: {
                error: t(
                  'storage_s3.errors.credentialsUnavailable',
                  'Stored S3 credentials cannot be read right now. Try again shortly.',
                ),
                code: ENCRYPTION_UNAVAILABLE_CODE,
              },
            }
          } else {
            throw error
          }
        }
      } finally {
        await createdContainer?.dispose?.()
      }
      try {
        effective = mergeMaskedSecretCredentials(
          integration.credentials,
          incoming,
          existing ?? {},
          unchangedSecretFields,
        )
      } catch (error) {
        if (error instanceof MaskedSecretDestinationChangedError) {
          reportTelemetryError(error, {
            module: 'storage_s3',
            code: 'storage_s3.masked_secret_destination_changed',
            attributes: { tenantId: input.tenantId },
          })
          const message = t(
            'integrations.credentials.errors.destinationChanged',
            'Re-enter stored secrets when changing the endpoint or connection target.',
          )
          return {
            ok: false,
            status: 422,
            body: {
              error: message,
              details: {
                fieldErrors: Object.fromEntries(error.fields.map((field) => [field, message])),
              },
            },
          }
        }
        throw error
      }
    }
    const parsed = tenantS3CredentialsSchema.safeParse(effective)
    if (!parsed.success) return reject()
    const normalized = Object.fromEntries(
      Object.entries(parsed.data).filter(([, value]) => value !== undefined),
    )
    return { ok: true, modifiedPayload: { credentials: normalized, unchangedSecretFields: [] } }
  },
}]
