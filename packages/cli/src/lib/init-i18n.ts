import { createTranslator } from '@open-mercato/shared/lib/i18n/translate'
import { createRequire } from 'node:module'

const requireLocale = createRequire(import.meta.url)

export function createInitTranslator(env: NodeJS.ProcessEnv) {
  const locale = (env.LC_ALL || env.LC_MESSAGES || env.LANG || 'en').split(/[_.-]/)[0].toLowerCase()
  const supportedLocale = ['en', 'pl', 'es', 'de', 'ko'].includes(locale) ? locale : 'en'
  const dictionary: Record<string, string> = requireLocale(`../i18n/${supportedLocale}.json`)
  return createTranslator(dictionary)
}
