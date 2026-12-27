'use client'

import { useT } from '@open-mercato/shared/lib/i18n/context'

import * as React from 'react'
import { Code, ShieldCheck } from 'lucide-react'
import { cn } from '@open-mercato/shared/lib/utils'
import type { PalettePhase, ConnectionStatus } from '../../types'

interface CommandFooterProps {
  phase: PalettePhase
  connectionStatus: ConnectionStatus
  isSessionAuthorized?: boolean
  showDebug?: boolean
  onToggleDebug?: () => void
}

function ConnectionIndicator({ status }: { status: ConnectionStatus }) {
  const t = useT()
  const statusConfig: Record<ConnectionStatus, { color: string; text: string }> = {
    connected: { color: 'bg-status-success-icon', text: t('ai_assistant.palette.connected') },
    connecting: { color: 'bg-status-warning-icon animate-pulse', text: t('ai_assistant.palette.connecting') },
    disconnected: { color: 'bg-muted-foreground', text: t('ai_assistant.palette.disconnected') },
    error: { color: 'bg-status-error-icon', text: t('ai_assistant.palette.error') },
  }

  const config = statusConfig[status]

  return (
    <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
      <div className={cn('h-1.5 w-1.5 rounded-full', config.color)} />
      <span>{config.text}</span>
    </div>
  )
}

function KeyboardShortcut({ keys }: { keys: string[] }) {
  return (
    <div className="flex items-center gap-0.5">
      {keys.map((key, i) => (
        <kbd
          key={i}
          className={cn(
            'inline-flex h-5 min-w-[20px] items-center justify-center rounded',
            'bg-muted px-1.5 text-overline font-medium text-muted-foreground'
          )}
        >
          {key}
        </kbd>
      ))}
    </div>
  )
}

export function CommandFooter({
  phase,
  connectionStatus,
  isSessionAuthorized = false,
  showDebug = false,
  onToggleDebug,
}: CommandFooterProps) {
  const t = useT()
  const idleShortcuts = [
    { label: t('ai_assistant.palette.submit'), keys: ['\u21B5'] },
    { label: t('ai_assistant.palette.close'), keys: ['Esc'] },
  ]

  const chatShortcuts = [
    { label: t('ai_assistant.palette.send'), keys: ['\u21B5'] },
    { label: t('ai_assistant.palette.back'), keys: ['Esc'] },
  ]

  const shortcuts = phase === 'idle' ? idleShortcuts : chatShortcuts

  return (
    <div className="relative flex items-center justify-between px-3 py-2 border-t bg-muted/30 text-xs">
      <div className="flex items-center gap-3">
        <ConnectionIndicator status={connectionStatus} />

        {/* Session authorization indicator */}
        {isSessionAuthorized && (
          <div className="flex items-center gap-1 text-xs text-status-success-text">
            <ShieldCheck className="h-3 w-3" />
            <span>{t('ai_assistant.palette.authorized')}</span>
          </div>
        )}

        {/* Debug toggle button */}
        {onToggleDebug && (
          <button
            type="button"
            onClick={onToggleDebug}
            className={cn(
              'flex items-center gap-1 transition-colors',
              showDebug
                ? 'text-status-info-text hover:text-status-info-text'
                : 'text-muted-foreground hover:text-foreground'
            )}
            title={t('ai_assistant.palette.toggleDebug')}
          >
            <Code className="w-3 h-3" />
            <span>{showDebug ? t('ai_assistant.palette.hideDebug') : t('ai_assistant.palette.debug')}</span>
          </button>
        )}
      </div>

      <div className="flex items-center gap-3">
        {shortcuts.map((shortcut, i) => (
          <div key={i} className="flex items-center gap-1.5 text-muted-foreground">
            <span>{shortcut.label}</span>
            <KeyboardShortcut keys={shortcut.keys} />
          </div>
        ))}
      </div>
    </div>
  )
}
