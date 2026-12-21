import * as React from 'react'
import { useT, type TranslateFn } from '@open-mercato/shared/lib/i18n/context'

const structuralProperties = new Set([
  'className', 'format', 'href', 'htmlFor', 'icon', 'id', 'key', 'ref',
  'role', 'size', 'style', 'tone', 'type', 'variant',
])

function localizeRecord(record: Record<string, unknown>, translate: TranslateFn, elementProps = false) {
  return Object.fromEntries(Object.entries(record).map(([key, value]) => [
    key,
    structuralProperties.has(key) || key.endsWith('Id') || key.endsWith('Ids') ||
      (key === 'status' && typeof value === 'string') ||
      key.startsWith('data-') || (elementProps && (key === 'value' || key === 'defaultValue'))
      ? value
      : localizeExample(value, translate),
  ]))
}

function localizeExample(value: unknown, translate: TranslateFn): unknown {
  if (typeof value === 'string') {
    return translate(`design_system.gallery.blockExamples.${value}`, value)
  }
  if (Array.isArray(value)) return value.map(item => localizeExample(item, translate))
  if (React.isValidElement<Record<string, unknown>>(value)) {
    return React.cloneElement(value, localizeRecord(value.props, translate, true))
  }
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    return localizeRecord(value as Record<string, unknown>, translate)
  }
  return value
}

export function useLocalizeBlockExample() {
  const translate = useT()
  return <Value,>(example: Value): Value => localizeExample(example, translate) as Value
}

function LocalizedBlockPreview({ render }: { render: () => React.ReactNode }) {
  const localize = useLocalizeBlockExample()
  return localize(render())
}

export function localizeBlockPreview(render: () => React.ReactNode): () => React.ReactNode {
  return () => <LocalizedBlockPreview render={render} />
}
