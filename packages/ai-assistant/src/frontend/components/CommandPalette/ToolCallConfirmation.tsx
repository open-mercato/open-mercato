'use client'

import { useT } from '@open-mercato/shared/lib/i18n/context'

import * as React from 'react'
import { Wrench, AlertTriangle, Loader2, Check, X } from 'lucide-react'
import { cn } from '@open-mercato/shared/lib/utils'
import { Button } from '@open-mercato/ui/primitives/button'
import type { PendingToolCall } from '../../types'

interface ToolCallConfirmationProps {
  toolCall: PendingToolCall
  onApprove: () => void
  onReject: () => void
}

const DESTRUCTIVE_PATTERNS = [/^delete/i, /^remove/i, /\.delete$/i, /\.remove$/i]

function isDestructive(toolName: string): boolean {
  return DESTRUCTIVE_PATTERNS.some((p) => p.test(toolName))
}

export function ToolCallConfirmation({
  toolCall,
  onApprove,
  onReject,
}: ToolCallConfirmationProps) {
  const t = useT()
  const destructive = isDestructive(toolCall.toolName)

  // Show different UI based on status
  if (toolCall.status === 'executing') {
    return (
      <div className="bg-muted/50 rounded-lg p-3 border animate-pulse">
        <div className="flex items-center gap-2">
          <Loader2 className="h-4 w-4 animate-spin text-primary" />
          <span className="text-sm">{t('ai_assistant.palette.running')} {toolCall.toolName}</span>
        </div>
      </div>
    )
  }

  if (toolCall.status === 'completed') {
    return (
      <div className="bg-status-success-bg rounded-lg p-3 border border-status-success-border">
        <div className="flex items-center gap-2">
          <Check className="h-4 w-4 text-status-success-icon" />
          <span className="text-sm text-status-success-text">
            {toolCall.toolName} · {t('ai_assistant.palette.success')}
          </span>
        </div>
      </div>
    )
  }

  if (toolCall.status === 'error') {
    return (
      <div className="bg-destructive/10 rounded-lg p-3 border border-destructive/20">
        <div className="flex items-center gap-2">
          <X className="h-4 w-4 text-destructive" />
          <span className="text-sm text-destructive">
            {toolCall.toolName} · {t('ai_assistant.palette.error')} · {toolCall.error || t('ai_assistant.palette.unknownError')}
          </span>
        </div>
      </div>
    )
  }

  if (toolCall.status === 'rejected') {
    return (
      <div className="bg-muted/30 rounded-lg p-3 border opacity-60">
        <div className="flex items-center gap-2">
          <X className="h-4 w-4 text-muted-foreground" />
          <span className="text-sm text-muted-foreground line-through">
            {toolCall.toolName} · {t('ai_assistant.palette.cancelled')}
          </span>
        </div>
      </div>
    )
  }

  // Pending state - show confirmation UI
  return (
    <div
      className={cn(
        'rounded-lg p-3 border',
        destructive
          ? 'bg-destructive/5 border-destructive/20'
          : 'bg-muted/50 border-border'
      )}
    >
      <div className="flex items-center gap-2 mb-2">
        {destructive ? (
          <AlertTriangle className="h-4 w-4 text-destructive" />
        ) : (
          <Wrench className="h-4 w-4 text-primary" />
        )}
        <span className="font-medium text-sm">
          {destructive ? t('ai_assistant.palette.destructive') : t('ai_assistant.palette.executePrompt')}
        </span>
      </div>

      <div className="font-mono text-xs bg-background rounded p-2 mb-3 overflow-auto max-h-32">
        <div className={cn('font-medium', destructive ? 'text-destructive' : 'text-primary')}>
          {toolCall.toolName}
        </div>
        {toolCall.args && Object.keys(toolCall.args).length > 0 && (
          <pre className="text-muted-foreground mt-1 whitespace-pre-wrap break-all">
            {JSON.stringify(toolCall.args, null, 2)}
          </pre>
        )}
      </div>

      {destructive && (
        <p className="text-xs text-destructive mb-3">{t('ai_assistant.palette.irreversible')}</p>
      )}

      <div className="flex gap-2">
        <Button size="sm" variant="outline" onClick={onReject} className="flex-1">
          {t('ai_assistant.palette.cancel')}
        </Button>
        <Button
          size="sm"
          variant={destructive ? 'destructive' : 'default'}
          onClick={onApprove}
          className="flex-1"
        >
          {destructive ? t('ai_assistant.palette.delete') : t('ai_assistant.palette.execute')}
        </Button>
      </div>
    </div>
  )
}
