import type { ZodError } from 'zod'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'

export async function localizeErasureFieldErrors(error: ZodError) {
  const { translate } = await resolveTranslations()
  return error.flatten((issue) => {
    switch (issue.message) {
      case 'data_exit.erasure.errors.targetRequired':
        return translate('data_exit.erasure.errors.targetRequired', 'Provide at least one subject or verified identifier.')
      case 'data_exit.erasure.errors.invalidTicketRef':
        return translate('data_exit.erasure.errors.invalidTicketRef', 'Use 1–64 letters, numbers, dots, underscores, or dashes.')
      default:
        return issue.message
    }
  }).fieldErrors
}
