import { NextResponse } from 'next/server'
import { ENCRYPTION_UNAVAILABLE_CODE } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'

export async function credentialsUnavailableResponse(): Promise<NextResponse> {
  const { t } = await resolveTranslations()
  return NextResponse.json(
    { error: t('integrations.credentials.errors.unavailable'), code: ENCRYPTION_UNAVAILABLE_CODE },
    { status: 503 },
  )
}

export async function credentialsSealedWhileDisabledResponse(): Promise<NextResponse> {
  const { t } = await resolveTranslations()
  return NextResponse.json(
    { error: t('integrations.credentials.errors.sealedWhileDisabled'), code: 'CREDENTIALS_SEALED_WHILE_DISABLED' },
    { status: 409 },
  )
}
