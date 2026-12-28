import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { getZodIssueTranslation } from '@open-mercato/shared/lib/i18n/translate'
import { z } from 'zod'

export async function resolveContentTranslation() {
  const { translate } = await resolveTranslations()
  return translate
}

export async function localizedContentError(key: string) {
  return (await resolveContentTranslation())(key)
}

export async function localizedValidationError(key: string, error: z.ZodError) {
  const translate = await resolveContentTranslation()
  const details = z.flattenError(error, (issue) => {
    const message = getZodIssueTranslation(issue as { message: string; params?: Record<string, unknown> })
    return message
      ? translate(message.key, message.fallback)
      : translate('content.legalDocuments.errors.invalidValue')
  })
  return { error: translate(key), details }
}
