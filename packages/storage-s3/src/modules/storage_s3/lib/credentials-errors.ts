import { NextResponse } from 'next/server'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'

const CREDENTIALS_ENCRYPTION_UNAVAILABLE_CODE = 'CREDENTIALS_ENCRYPTION_UNAVAILABLE'
const RETRY_AFTER_SECONDS = '30'

type Translate = (key: string, fallback: string) => string

type CredentialsErrorOptions = {
  telemetryCode?: string
  unavailableCode?: string
}

export function credentialsErrorResponse(
  error: unknown,
  t: Translate,
  tenantId: string,
  options: CredentialsErrorOptions = {},
): NextResponse {
  const { code, reason } = (error ?? {}) as { code?: unknown; reason?: unknown }
  if (code !== CREDENTIALS_ENCRYPTION_UNAVAILABLE_CODE || (reason !== 'no-dek' && reason !== 'undecryptable' && reason !== 'sealed-while-disabled')) {
    throw error
  }
  getTelemetryRuntime()?.reportError(error as Error, {
    module: 'storage_s3',
    code: options.telemetryCode ?? 'storage_s3.credentials_unavailable',
    attributes: { tenantId, reason },
  })
  if (reason === 'no-dek') {
    return NextResponse.json(
      {
        error: t('storage_s3.errors.credentialsUnavailable', 'Stored S3 credentials cannot be read right now. Try again shortly.'),
        ...(options.unavailableCode ? { code: options.unavailableCode } : {}),
      },
      { status: 503, headers: { 'Retry-After': RETRY_AFTER_SECONDS } },
    )
  }
  if (reason === 'sealed-while-disabled') {
    return NextResponse.json(
      {
        error: t('storage_s3.errors.credentialsSealedWhileDisabled', 'Stored S3 credentials were saved with encryption, which is now turned off. Ask your system operator to turn it back on. Re-entering the credentials stores them unencrypted.'),
        code: 'CREDENTIALS_SEALED_WHILE_DISABLED',
      },
      { status: 409 },
    )
  }
  return NextResponse.json(
    {
      error: t('storage_s3.errors.credentialsUndecryptable', 'Stored S3 credentials cannot be opened. Re-enter them in the integration settings.'),
      code: 'CREDENTIALS_UNDECRYPTABLE',
    },
    { status: 409 },
  )
}
