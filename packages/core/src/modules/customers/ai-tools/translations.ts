import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { TranslateParams } from '@open-mercato/shared/lib/i18n/context'

export async function translateCustomerToolMessage(key: string, fallback: string, params?: TranslateParams): Promise<string> {
  const { translate } = await resolveTranslations()
  return translate(key, fallback, params)
}
