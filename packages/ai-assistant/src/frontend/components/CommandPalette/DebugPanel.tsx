'use client'

import { useT } from '@open-mercato/shared/lib/i18n/context'

import * as React from 'react'
import { Code, X, Trash2 } from 'lucide-react'
import { JsonView } from 'react-json-view-lite'
import { cn } from '@open-mercato/shared/lib/utils'
import { resolveDisplayTimeZone } from '@open-mercato/ui/primitives/date-locale-settings'

export interface DebugEvent {
  id: string
  timestamp: Date
  type: 'thinking' | 'tool-call' | 'tool-result' | 'text' | 'error' | 'done' | 'message' | 'connection' | 'metadata' | 'debug' | 'question' | 'session-authorized'
  data: unknown
}

interface DebugPanelProps {
  events: DebugEvent[]
  onClear: () => void
  isOpen: boolean
  onToggle: () => void
}

export function DebugPanel({ events, onClear, isOpen, onToggle }: DebugPanelProps) {
  const t = useT()
  const scrollRef = React.useRef<HTMLDivElement>(null)

  // Filter out text events - only show tool calls, results, errors, etc.
  const filteredEvents = React.useMemo(
    () => events.filter((e) => e.type !== 'text'),
    [events]
  )

  React.useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight
    }
  }, [filteredEvents])

  if (!isOpen) {
    return null
  }

  return (
    <div className="flex flex-col h-full min-h-0">
      <div className="flex-shrink-0 flex items-center justify-between px-3 py-2 border-b border-border">
        <span className="text-xs font-medium text-foreground">{t('ai_assistant.palette.debugEvents')} ({filteredEvents.length})</span>
        <div className="flex gap-2">
          <button
            onClick={onClear}
            className="text-muted-foreground hover:text-foreground"
            title={t('ai_assistant.palette.clearEvents')}
          >
            <Trash2 className="w-3 h-3" />
          </button>
          <button
            onClick={onToggle}
            className="text-muted-foreground hover:text-foreground"
            title={t('ai_assistant.palette.closeDebug')}
          >
            <X className="w-3 h-3" />
          </button>
        </div>
      </div>
      <div ref={scrollRef} className="flex-1 min-h-0 overflow-y-auto p-2 space-y-1">
        {filteredEvents.map((event) => (
          <DebugEventRow key={event.id} event={event} />
        ))}
        {filteredEvents.length === 0 && (
          <p className="text-xs text-muted-foreground text-center py-4">{t('ai_assistant.palette.noEvents')}</p>
        )}
      </div>
    </div>
  )
}

// Recursively parse stringified JSON fields
function parseNestedJson(data: unknown, depth = 0): unknown {
  if (depth >= 12) return null
  if (typeof data === 'string') {
    try {
      const parsed = JSON.parse(data)
      return parseNestedJson(parsed, depth + 1)
    } catch {
      return data
    }
  }
  if (Array.isArray(data)) {
    return data.map(item => parseNestedJson(item, depth + 1))
  }
  if (data && typeof data === 'object') {
    const result: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(data)) {
      result[key] = parseNestedJson(value, depth + 1)
    }
    return result
  }
  return data
}

// Custom dark styles for better readability (no external CSS needed)
const customDarkStyles: Record<string, string> = {
  container: 'bg-transparent text-overline leading-relaxed font-mono',
  basicChildStyle: 'pl-4 ml-0',
  label: 'text-status-info-text mr-1',
  nullValue: 'text-muted-foreground italic',
  undefinedValue: 'text-muted-foreground italic',
  stringValue: 'text-status-success-text',
  booleanValue: 'text-status-warning-text',
  numberValue: 'text-status-info-text',
  otherValue: 'text-foreground',
  punctuation: 'text-muted-foreground',
  collapseIcon: 'text-muted-foreground cursor-pointer select-none mr-1',
  expandIcon: 'text-muted-foreground cursor-pointer select-none mr-1',
  collapsedContent: 'text-muted-foreground',
}

function DebugEventRow({ event }: { event: DebugEvent }) {
  const t = useT()
  const [expanded, setExpanded] = React.useState(false)
  const typeColors: Record<string, string> = {
    'thinking': 'text-status-warning-text',
    'tool-call': 'text-status-info-text',
    'tool-result': 'text-status-success-text',
    'text': 'text-foreground',
    'error': 'text-status-error-text',
    'done': 'text-status-info-text',
    'message': 'text-status-warning-text',
    'connection': 'text-status-info-text',
    'metadata': 'text-status-success-text',
    'debug': 'text-muted-foreground',
    'question': 'text-status-warning-text',
  }

  const formatTime = (date: Date) => {
    return date.toLocaleTimeString('en-US', {
      timeZone: resolveDisplayTimeZone(),
      hour12: false,
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }) + '.' + String(date.getMilliseconds()).padStart(3, '0')
  }

  // Parse nested JSON strings for better display
  const parsedData = React.useMemo(() => parseNestedJson(event.data), [event.data])

  return (
    <div className="text-xs font-mono">
      <button
        onClick={() => setExpanded(!expanded)}
        className="w-full text-left flex items-center gap-2 hover:bg-muted rounded px-1 py-0.5"
      >
        <span className="text-muted-foreground flex-shrink-0">
          {formatTime(event.timestamp)}
        </span>
        <span className={cn('font-medium flex-shrink-0', typeColors[event.type] || 'text-muted-foreground')}>
          {event.type}
        </span>
        <span className="text-muted-foreground truncate flex-1">
          {getEventPreview(event, t)}
        </span>
        <span className="text-muted-foreground flex-shrink-0">
          {expanded ? '▼' : '▶'}
        </span>
      </button>
      {expanded && (
        <div className="bg-muted rounded p-2 mt-1 overflow-x-auto max-h-[300px] overflow-y-auto">
          <JsonView
            data={parsedData as object}
            style={customDarkStyles}
            shouldExpandNode={(level) => level < 2}
          />
        </div>
      )}
    </div>
  )
}

function getEventPreview(event: DebugEvent, t: ReturnType<typeof useT>): string {
  const data = event.data as Record<string, unknown>

  if (event.type === 'thinking') {
    return t('ai_assistant.palette.processing')
  }
  if (event.type === 'tool-call') {
    const toolName = data?.toolName as string || 'unknown'
    const args = data?.args
    const argsPreview = args ? JSON.stringify(args).substring(0, 40) : ''
    return `${toolName}(${argsPreview}${argsPreview.length >= 40 ? '...' : ''})`
  }
  if (event.type === 'tool-result') {
    const result = data?.result
    const resultPreview = typeof result === 'string'
      ? result.substring(0, 50)
      : JSON.stringify(result)?.substring(0, 50)
    return `→ ${resultPreview}${resultPreview && resultPreview.length >= 50 ? '...' : ''}`
  }
  if (event.type === 'text') {
    const content = data?.content as string || ''
    return content.substring(0, 50) + (content.length > 50 ? '...' : '')
  }
  if (event.type === 'error') {
    return data?.error as string || t('ai_assistant.palette.unknownError')
  }
  if (event.type === 'message') {
    const role = data?.role as string || ''
    const content = data?.content as string || ''
    return `[${role}] ${content.substring(0, 40)}...`
  }
  if (event.type === 'connection') {
    return data?.status as string || ''
  }
  if (event.type === 'metadata') {
    const model = data?.model as string || ''
    const tokens = data?.tokens as { input?: number; output?: number } | undefined
    const durationMs = data?.durationMs as number | undefined
    const parts: string[] = []
    if (model) parts.push(model)
    if (tokens) parts.push(`${tokens.input || 0}→${tokens.output || 0} tokens`)
    if (durationMs) parts.push(`${(durationMs / 1000).toFixed(1)}s`)
    return parts.join(' | ') || t('ai_assistant.palette.noMetadata')
  }
  if (event.type === 'debug') {
    const partType = data?.partType as string || 'unknown'
    return t('ai_assistant.palette.unknown') + ' · ' + partType
  }
  if (event.type === 'question') {
    // Use the enriched questionText field if available (added by frontend)
    const questionText = (data?.questionText as string)
      || (data?.question as { questions?: Array<{ question: string }> })?.questions?.[0]?.question
      || (data?.header as string)
      || t('ai_assistant.palette.confirmation')
    return questionText.substring(0, 50) + (questionText.length > 50 ? '...' : '')
  }
  return ''
}

// Export a toggle button component for use in footer
export function DebugToggleButton({
  isOpen,
  onToggle
}: {
  isOpen: boolean
  onToggle: () => void
}) {
  const t = useT()
  return (
    <button
      type="button"
      onClick={onToggle}
      className={cn(
        'flex items-center gap-1 text-xs transition-colors',
        isOpen
          ? 'text-status-info-text hover:text-status-info-text'
          : 'text-muted-foreground hover:text-foreground'
      )}
      title={t('ai_assistant.palette.toggleDebug')}
    >
      <Code className="w-3 h-3" />
      <span>{isOpen ? t('ai_assistant.palette.hideDebug') : t('ai_assistant.palette.debug')}</span>
    </button>
  )
}
