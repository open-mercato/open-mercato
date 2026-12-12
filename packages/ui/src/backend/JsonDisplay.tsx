"use client"

import * as React from 'react'
import { cn } from '@open-mercato/shared/lib/utils'
import { useOptionalT } from '@open-mercato/shared/lib/i18n/context'
import { createTranslator } from '@open-mercato/shared/lib/i18n/translate'
import { Button } from '../primitives/button'
import { Check, Copy, ChevronRight, ChevronDown } from 'lucide-react'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('ui')
const fallbackTranslate = createTranslator({})

type JsonDisplayProps = {
  data: unknown
  title?: string
  className?: string
  defaultExpanded?: boolean
  maxInitialDepth?: number
  theme?: 'light' | 'dark'
  showCopy?: boolean
  maxHeight?: string
}

type JsonNodeProps = {
  data: unknown
  depth: number
  maxInitialDepth: number
  theme: 'light' | 'dark'
  isLast?: boolean
  parentKey?: string
}

export function JsonDisplay({
  data,
  title,
  className,
  defaultExpanded = false,
  maxInitialDepth = 2,
  theme = 'light',
  showCopy = true,
  maxHeight,
}: JsonDisplayProps) {
  const t = useOptionalT() ?? fallbackTranslate
  const [copied, setCopied] = React.useState(false)

  const jsonString = React.useMemo(() => {
    try {
      return JSON.stringify(data, null, 2)
    } catch (err) {
      return String(data)
    }
  }, [data])

  const handleCopy = React.useCallback(async () => {
    try {
      await navigator.clipboard.writeText(jsonString)
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    } catch (err) {
      logger.error('Failed to copy to clipboard', { err })
    }
  }, [jsonString])

  const containerClasses = cn(
    'rounded-lg border bg-card p-6',
    className
  )

  return (
    <div className={containerClasses}>
      {(title || showCopy) && (
        <div className="flex items-center justify-between mb-4">
          {title && <h2 className="text-lg font-semibold">{title}</h2>}
          {showCopy && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={handleCopy}
              className="h-7 px-2"
            >
              {copied ? (
                <>
                  <Check className="h-3 w-3 mr-1" />
                  <span className="text-xs">{t('ui.jsonDisplay.copied', 'Copied')}</span>
                </>
              ) : (
                <>
                  <Copy className="h-3 w-3 mr-1" />
                  <span className="text-xs">{t('ui.jsonDisplay.copy', 'Copy')}</span>
                </>
              )}
            </Button>
          )}
        </div>
      )}
      <div
        className="bg-muted p-4 rounded overflow-x-auto font-mono text-sm"
        style={maxHeight ? { maxHeight, overflowY: 'auto' } : undefined}
      >
        <JsonNode
          data={data}
          depth={0}
          maxInitialDepth={defaultExpanded ? Infinity : maxInitialDepth}
          theme={theme}
        />
      </div>
    </div>
  )
}

const JsonNode = React.memo<JsonNodeProps>(({ data, depth, maxInitialDepth, theme, isLast = true, parentKey }) => {
  const [isExpanded, setIsExpanded] = React.useState(depth < maxInitialDepth)

  const indent = depth * 16

  const themeClasses = {
    key: theme === 'light' ? 'text-blue-600' : 'text-blue-400',
    string: theme === 'light' ? 'text-green-600' : 'text-green-400',
    number: theme === 'light' ? 'text-purple-600' : 'text-purple-400',
    boolean: theme === 'light' ? 'text-orange-600' : 'text-orange-400',
    null: 'text-muted-foreground',
    punctuation: 'text-muted-foreground',
  }

  if (data === null) {
    return (
      <span className={themeClasses.null}>null</span>
    )
  }

  if (data === undefined) {
    return (
      <span className={themeClasses.null}>undefined</span>
    )
  }

  if (typeof data === 'string') {
    return (
      <span className={themeClasses.string}>&quot;{data}&quot;</span>
    )
  }

  if (typeof data === 'number') {
    return (
      <span className={themeClasses.number}>{data}</span>
    )
  }

  if (typeof data === 'boolean') {
    return (
      <span className={themeClasses.boolean}>{String(data)}</span>
    )
  }

  if (Array.isArray(data)) {
    if (data.length === 0) {
      return <span className={themeClasses.punctuation}>[]</span>
    }

    return (
      <span>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-auto px-1 -mx-1"
          onClick={() => setIsExpanded(!isExpanded)}
        >
          {isExpanded ? (
            <ChevronDown className="h-3 w-3 mr-1" />
          ) : (
            <ChevronRight className="h-3 w-3 mr-1" />
          )}
          <span className={themeClasses.punctuation}>
            [{data.length}]
          </span>
        </Button>
        {isExpanded && (
          <>
            <br />
            {data.map((item, index) => (
              <div key={index} style={{ paddingLeft: `${indent + 16}px` }}>
                <JsonNode
                  data={item}
                  depth={depth + 1}
                  maxInitialDepth={maxInitialDepth}
                  theme={theme}
                  isLast={index === data.length - 1}
                />
                {index < data.length - 1 && (
                  <span className={themeClasses.punctuation}>,</span>
                )}
                <br />
              </div>
            ))}
            <span style={{ paddingLeft: `${indent}px` }} className={themeClasses.punctuation}>
              ]
            </span>
          </>
        )}
      </span>
    )
  }

  if (typeof data === 'object') {
    const entries = Object.entries(data)

    if (entries.length === 0) {
      return <span className={themeClasses.punctuation}>{'{}'}</span>
    }

    return (
      <span>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-auto px-1 -mx-1"
          onClick={() => setIsExpanded(!isExpanded)}
        >
          {isExpanded ? (
            <ChevronDown className="h-3 w-3 mr-1" />
          ) : (
            <ChevronRight className="h-3 w-3 mr-1" />
          )}
          <span className={themeClasses.punctuation}>
            {'{'}{entries.length}{'}'}
          </span>
        </Button>
        {isExpanded && (
          <>
            <br />
            {entries.map(([key, value], index) => (
              <div key={key} style={{ paddingLeft: `${indent + 16}px` }}>
                <span className={themeClasses.key}>&quot;{key}&quot;</span>
                <span className={themeClasses.punctuation}>: </span>
                <JsonNode
                  data={value}
                  depth={depth + 1}
                  maxInitialDepth={maxInitialDepth}
                  theme={theme}
                  isLast={index === entries.length - 1}
                  parentKey={key}
                />
                {index < entries.length - 1 && (
                  <span className={themeClasses.punctuation}>,</span>
                )}
                <br />
              </div>
            ))}
            <span style={{ paddingLeft: `${indent}px` }} className={themeClasses.punctuation}>
              {'}'}
            </span>
          </>
        )}
      </span>
    )
  }

  return <span className={themeClasses.null}>{String(data)}</span>
})

JsonNode.displayName = 'JsonNode'
