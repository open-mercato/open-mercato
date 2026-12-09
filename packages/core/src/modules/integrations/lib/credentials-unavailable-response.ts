import { NextResponse } from 'next/server'
import { ENCRYPTION_UNAVAILABLE_CODE } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import { resolveEncryptionRetryAfterSeconds } from '@open-mercato/shared/lib/encryption/kms'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'

/**
 * The answer while the tenant key cannot be used for the credentials: 503 with the translated
 * message, the `ENCRYPTION_UNAVAILABLE` code and, while a remote key store is configured,
 * `Retry-After` (D69).
 */
export async function credentialsUnavailableResponse(): Promise<NextResponse> {
  const { t } = await resolveTranslations()
  const retryAfter = resolveEncryptionRetryAfterSeconds()
  return NextResponse.json(
    { error: t('integrations.credentials.errors.unavailable'), code: ENCRYPTION_UNAVAILABLE_CODE },
    { status: 503, ...(retryAfter === null ? {} : { headers: { 'Retry-After': String(retryAfter) } }) },
  )
}

export async function credentialsSealedWhileDisabledResponse(): Promise<NextResponse> {
  const { t } = await resolveTranslations()
  return NextResponse.json(
    { error: t('integrations.credentials.errors.sealedWhileDisabled'), code: 'CREDENTIALS_SEALED_WHILE_DISABLED' },
    { status: 409 },
  )
}
