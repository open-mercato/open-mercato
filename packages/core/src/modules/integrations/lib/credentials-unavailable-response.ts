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
