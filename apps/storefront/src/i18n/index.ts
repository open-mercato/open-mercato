import en from './en.json'
import pl from './pl.json'

export type MessageKey = keyof typeof en
export type Translate = (key: MessageKey, values?: Record<string, string | number>) => string

const dictionaries: Record<string, Partial<Record<MessageKey, string>>> = { en, pl }

export function createTranslator(locale: string): Translate {
  const language = locale.toLowerCase().split('-')[0]
  const dictionary = dictionaries[language] ?? en
  return (key, values) => {
    const template = dictionary[key] ?? en[key]
    if (!values) return template
    return template.replace(/\{(\w+)\}/g, (match, name: string) => (name in values ? String(values[name]) : match))
  }
}
