import type { TranslateParams } from './context'

// 1: `{name, select, other {text}}`; 2: `{{name}}`; 3: `{name}`. The text may hold `{name}` placeholders.
const TOKEN = /\{(\w+),\s*select,\s*other\s*\{((?:[^{}]|\{\w+\})*)\}\s*\}|\{\{(\w+)\}\}|\{(\w+)\}/g

/**
 * Fills a dictionary text with params. `{name}` and `{{name}}` are replaced by the value and stay as
 * they are when the param is missing. `{name, select, other {text}}` marks an optional part: the text
 * is kept only when the param has a value, so "won{value, select, other { ({value})}}" reads "won" or
 * "won (USD 100)". This is the only ICU form supported; any other one is left untouched.
 */
export function formatMessage(template: string, params?: TranslateParams): string {
  if (!params) return template
  return template.replace(TOKEN, (match, optionalKey?: string, optionalText?: string, doubleKey?: string, singleKey?: string) => {
    if (optionalKey) {
      const value = params[optionalKey]
      return value === undefined || value === null || value === '' ? '' : formatMessage(optionalText ?? '', params)
    }
    const key = doubleKey ?? singleKey
    const value = key ? params[key] : undefined
    return value === undefined ? match : String(value)
  })
}
