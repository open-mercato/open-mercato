import type { Dict, TranslateFn, TranslateParams } from './context'
import { formatMessage } from './format'

export type TranslateWithFallbackFn = (key: string, fallback?: string, params?: TranslateParams) => string

export function createTranslator(dict: Dict): TranslateFn {
  const translator = ((key: string, fallbackOrParams?: string | TranslateParams, params?: TranslateParams) => {
    let fallback: string | undefined
    let resolvedParams: TranslateParams | undefined

    if (typeof fallbackOrParams === 'string') {
      fallback = fallbackOrParams
      resolvedParams = params
    } else {
      resolvedParams = fallbackOrParams
    }

    const template = dict[key] ?? fallback ?? key
    return formatMessage(template, resolvedParams)
  }) as TranslateFn

  return translator
}

export function translateWithFallback(
  t: TranslateFn,
  key: string,
  fallback?: string,
  params?: TranslateParams,
): string {
  const value = params ? t(key, params) : t(key)
  if (value !== key) return value
  if (fallback === undefined) return key
  return formatMessage(fallback, params)
}

export function createTranslatorWithFallback(translate: TranslateFn): TranslateWithFallbackFn {
  return (key, fallback, params) => translateWithFallback(translate, key, fallback, params)
}

export function createFallbackTranslator(dict: Dict): TranslateWithFallbackFn {
  const t = createTranslator(dict)
  return (key, fallback, params) => translateWithFallback(t, key, fallback, params)
}

export function getZodIssueTranslation(issue: { message: string; params?: Record<string, unknown> }) {
  const key = issue.params?.i18nKey
  if (typeof key !== 'string' || !key) return null
  const fallback = issue.params?.i18nFallback
  return { key, fallback: typeof fallback === 'string' ? fallback : issue.message }
}
