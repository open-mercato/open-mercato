"use client"
import * as React from 'react'
import { Lightbulb, Info } from 'lucide-react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { Button } from '../primitives/button'

export type ContextHelpProps = {
  title: React.ReactNode
  children: React.ReactNode
  defaultOpen?: boolean
  bulb?: boolean
  className?: string
}

export function ContextHelp({ title, children, defaultOpen = false, bulb = true, className = '' }: ContextHelpProps) {
  const t = useT()
  const [open, setOpen] = React.useState<boolean>(defaultOpen)
  const Icon = bulb ? Lightbulb : Info
  return (
    <div className={`rounded-md border bg-card ${className}`}>
      <Button
        type="button"
        variant="ghost"
        className="h-auto min-h-9 w-full justify-start gap-2 whitespace-normal px-4 py-3 text-left hover:bg-accent/50"
        aria-expanded={open}
        onClick={() => setOpen(v => !v)}
      >
        <Icon size={16} className={`shrink-0 ${open ? 'text-amber-500' : 'text-muted-foreground'}`} />
        <span className="min-w-0 flex-1 font-medium">{title}</span>
        <span className="ml-auto shrink-0 text-xs text-muted-foreground">{open ? t('ui.contextHelp.hide', 'Hide') : t('ui.contextHelp.show', 'Show')}</span>
      </Button>
      {open ? (
        <div className="px-4 pb-4 pt-1 border-t text-sm leading-relaxed">
          {children}
        </div>
      ) : null}
    </div>
  )
}

