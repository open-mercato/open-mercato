"use client"

import * as React from 'react'
import { Check, ChevronRight, Copy } from 'lucide-react'
import { cn } from '@open-mercato/shared/lib/utils'
import { useOptionalT, type TranslateFn } from '@open-mercato/shared/lib/i18n/context'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { IconButton } from '../primitives/icon-button'

const logger = createLogger('ui')

type JsonDisplayProps = {
  data: unknown
  title?: string
  className?: string
  defaultExpanded?: boolean
  maxInitialDepth?: number
  /** @deprecated Colors come from theme tokens and follow the app's light/dark mode. earliest-removal=0.13.0 */
  theme?: 'light' | 'dark'
  showCopy?: boolean
  maxHeight?: string
}

const TOKEN_CLASS = {
  key: 'text-badge-purple-text',
  string: 'text-badge-teal-text',
  number: 'text-badge-sky-text',
  boolean: 'text-accent-orange-text',
  empty: 'text-muted-foreground italic',
  punctuation: 'text-muted-foreground',
} as const

function useJsonDisplayT(): TranslateFn {
  const translate = useOptionalT()
  return React.useCallback<TranslateFn>(
    (key, fallbackOrParams, maybeParams) => {
      if (translate) return translate(key, fallbackOrParams, maybeParams)
      const fallback = typeof fallbackOrParams === 'string' ? fallbackOrParams : key
      const params = (typeof fallbackOrParams === 'object' ? fallbackOrParams : maybeParams) ?? {}
      return fallback.replace(/\{(\w+)\}/g, (match, name: string) => (name in params ? String(params[name]) : match))
    },
    [translate],
  )
}

function stringify(data: unknown): string {
  if (typeof data === 'string') return data
  try {
    return JSON.stringify(data, null, 2) ?? String(data)
  } catch {
    return String(data)
  }
}

function isContainer(value: unknown): value is Record<string, unknown> | unknown[] {
  return value !== null && typeof value === 'object'
}

function entriesOf(value: Record<string, unknown> | unknown[]): Array<[string | null, unknown]> {
  if (Array.isArray(value)) return value.map((item) => [null, item])
  return Object.entries(value)
}

/**
 * Read-only JSON viewer: one value per line, indentation guides, collapsible
 * objects and arrays, and a copy action for the whole payload.
 */
export function JsonDisplay({
  data,
  title,
  className,
  defaultExpanded = false,
  maxInitialDepth = 2,
  showCopy = true,
  maxHeight,
}: JsonDisplayProps) {
  const t = useJsonDisplayT()
  const [copied, setCopied] = React.useState(false)
  const jsonString = React.useMemo(() => stringify(data), [data])

  React.useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), 2000)
    return () => clearTimeout(timer)
  }, [copied])

  const handleCopy = React.useCallback(async () => {
    try {
      await navigator.clipboard.writeText(jsonString)
      setCopied(true)
    } catch (err) {
      logger.error('Failed to copy to clipboard', { err })
    }
  }, [jsonString])

  const copyLabel = copied ? t('common.copied', 'Copied') : t('common.copy', 'Copy')
  const copyButton = showCopy ? (
    <IconButton
      type="button"
      variant="ghost"
      size="xs"
      onClick={handleCopy}
      aria-label={copyLabel}
      title={copyLabel}
      data-testid="json-display-copy"
    >
      {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
    </IconButton>
  ) : null

  return (
    <div
      className={cn('relative overflow-hidden rounded-lg border border-border bg-muted/40', className)}
      data-slot="json-display"
    >
      {title ? (
        <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-1.5">
          <h3 className="truncate text-sm font-medium text-foreground">{title}</h3>
          {copyButton}
        </div>
      ) : copyButton ? (
        <div className="absolute right-1.5 top-1.5 z-10 rounded-md bg-muted/80">{copyButton}</div>
      ) : null}
      <div
        role="tree"
        className={cn('overflow-auto py-2 pl-1 font-mono text-xs leading-5', !title && copyButton ? 'pr-9' : 'pr-3')}
        style={maxHeight ? { maxHeight } : undefined}
      >
        <JsonNode
          name={null}
          value={data}
          depth={0}
          isLast
          maxInitialDepth={defaultExpanded ? Number.POSITIVE_INFINITY : maxInitialDepth}
        />
      </div>
    </div>
  )
}

type JsonNodeProps = {
  name: string | null
  value: unknown
  depth: number
  isLast: boolean
  maxInitialDepth: number
}

function KeyLabel({ name }: { name: string | null }) {
  if (name === null) return null
  return (
    <>
      <span className={TOKEN_CLASS.key}>&quot;{name}&quot;</span>
      <span className={TOKEN_CLASS.punctuation}>:&nbsp;</span>
    </>
  )
}

function Comma({ show }: { show: boolean }) {
  return show ? <span className={TOKEN_CLASS.punctuation}>,</span> : null
}

function PrimitiveValue({ value }: { value: unknown }) {
  if (value === null) return <span className={TOKEN_CLASS.empty}>null</span>
  if (value === undefined) return <span className={TOKEN_CLASS.empty}>undefined</span>
  if (typeof value === 'string') {
    return <span className={cn(TOKEN_CLASS.string, 'whitespace-pre-wrap break-words')}>&quot;{value}&quot;</span>
  }
  if (typeof value === 'number' || typeof value === 'bigint') return <span className={TOKEN_CLASS.number}>{String(value)}</span>
  if (typeof value === 'boolean') return <span className={TOKEN_CLASS.boolean}>{String(value)}</span>
  return <span className={TOKEN_CLASS.empty}>{String(value)}</span>
}

const JsonNode = React.memo(function JsonNode({ name, value, depth, isLast, maxInitialDepth }: JsonNodeProps) {
  const t = useJsonDisplayT()
  const [expanded, setExpanded] = React.useState(depth < maxInitialDepth)

  if (!isContainer(value)) {
    return (
      <div role="treeitem" aria-selected={false} className="flex min-w-0 rounded-sm hover:bg-muted">
        <span className="w-4 shrink-0" aria-hidden />
        <span className="min-w-0">
          <KeyLabel name={name} />
          <PrimitiveValue value={value} />
          <Comma show={!isLast} />
        </span>
      </div>
    )
  }

  const entries = entriesOf(value)
  const [open, close] = Array.isArray(value) ? ['[', ']'] : ['{', '}']

  if (entries.length === 0) {
    return (
      <div role="treeitem" aria-selected={false} className="flex min-w-0 rounded-sm hover:bg-muted">
        <span className="w-4 shrink-0" aria-hidden />
        <span className="min-w-0">
          <KeyLabel name={name} />
          <span className={TOKEN_CLASS.punctuation}>{open}{close}</span>
          <Comma show={!isLast} />
        </span>
      </div>
    )
  }

  const toggle = () => setExpanded((current) => !current)
  const countLabel = Array.isArray(value)
    ? t('ui.jsonDisplay.items', '{count} items', { count: entries.length })
    : t('ui.jsonDisplay.keys', '{count} keys', { count: entries.length })

  return (
    <div role="treeitem" aria-selected={false} aria-expanded={expanded}>
      <div className="flex min-w-0 rounded-sm hover:bg-muted">
        <IconButton
          type="button"
          variant="ghost"
          size="xs"
          onClick={toggle}
          aria-label={expanded ? t('ui.jsonDisplay.collapse', 'Collapse') : t('ui.jsonDisplay.expand', 'Expand')}
          className="mt-0.5 size-4 shrink-0 rounded-sm text-muted-foreground hover:text-foreground"
        >
          <ChevronRight className={cn('size-3 transition-transform', expanded && 'rotate-90')} aria-hidden />
        </IconButton>
        <span className="min-w-0 cursor-pointer" onClick={toggle}>
          <KeyLabel name={name} />
          <span className={TOKEN_CLASS.punctuation}>{open}</span>
          {expanded ? null : (
            <>
              <span className="mx-0.5 rounded-sm bg-muted px-1 text-muted-foreground">…</span>
              <span className={TOKEN_CLASS.punctuation}>{close}</span>
              <Comma show={!isLast} />
              <span className="ml-2 font-sans text-muted-foreground">{countLabel}</span>
            </>
          )}
        </span>
      </div>
      {expanded ? (
        <>
          <div role="group" className="ml-2 border-l border-border pl-1.5">
            {entries.map(([childName, childValue], index) => (
              <JsonNode
                key={childName ?? index}
                name={childName}
                value={childValue}
                depth={depth + 1}
                isLast={index === entries.length - 1}
                maxInitialDepth={maxInitialDepth}
              />
            ))}
          </div>
          <div className="flex">
            <span className="w-4 shrink-0" aria-hidden />
            <span className={TOKEN_CLASS.punctuation}>{close}</span>
            <Comma show={!isLast} />
          </div>
        </>
      ) : null}
    </div>
  )
})
