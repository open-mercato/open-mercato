"use client"

import * as React from 'react'
import { ArrowUp } from 'lucide-react'
import { cn } from '@open-mercato/shared/lib/utils'
import { IconButton } from '@open-mercato/ui/primitives/icon-button'
import { Kbd } from '@open-mercato/ui/primitives/kbd'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { Textarea } from '@open-mercato/ui/primitives/textarea'

export type PromptComposerProps = {
  value: string
  onValueChange: (value: string) => void
  onSubmit: () => void
  placeholder: string
  ariaLabel: string
  submitLabel: string
  canSubmit: boolean
  /** Shows a spinner in the submit button and locks the field while a request runs. */
  busy?: boolean
  /** Text the Tab key drops into an empty field; a `Tab` hint is shown while it applies. */
  suggestion?: string | null
  /** Key name shown once the field can be submitted, e.g. `Enter`. */
  enterHint?: string | null
  size?: 'default' | 'lg'
  autoFocus?: boolean
  className?: string
}

const SUBMIT_CLASS = {
  ready: 'bg-brand-violet text-brand-violet-foreground hover:bg-brand-violet/90 hover:text-brand-violet-foreground',
  idle: 'bg-brand-violet-soft text-chart-violet disabled:bg-brand-violet-soft disabled:text-chart-violet disabled:opacity-100',
} as const

const FRAME_CLASS = {
  default: 'gap-2 rounded-xl py-1.5 pl-4 pr-1.5',
  lg: 'gap-3 rounded-2xl py-2.5 pl-5 pr-2.5',
} as const

const FIELD_CLASS = {
  default: 'py-1.5 text-base leading-6',
  lg: 'py-2.5 text-base leading-6 md:text-lg md:leading-7',
} as const

/**
 * The one AI prompt field on the dashboard: a white framed box whose whole surface focuses the text
 * field, a violet focus ring, Tab to accept the suggested text and a submit arrow that stays at the
 * bottom edge while the text grows. Used by the brief, the session refine box and the empty view creator.
 */
export function PromptComposer({ value, onValueChange, onSubmit, placeholder, ariaLabel, submitLabel, canSubmit, busy = false, suggestion = null, enterHint = null, size = 'default', autoFocus = false, className }: PromptComposerProps) {
  const fieldRef = React.useRef<HTMLTextAreaElement>(null)
  const empty = value.trim().length === 0
  const submit = () => { if (canSubmit && !busy) onSubmit() }

  return (
    <form
      onSubmit={(event) => { event.preventDefault(); submit() }}
      onMouseDown={(event) => {
        if ((event.target as HTMLElement).closest('button, textarea')) return
        event.preventDefault()
        fieldRef.current?.focus()
      }}
      data-slot="prompt-composer"
      className={cn(
        'flex w-full cursor-text items-end border border-input bg-background text-left shadow-xs transition-shadow',
        'focus-within:border-chart-violet focus-within:ring-4 focus-within:ring-brand-violet/25',
        FRAME_CLASS[size],
        className,
      )}
    >
      <Textarea
        ref={fieldRef}
        value={value}
        rows={1}
        autoResize
        autoFocus={autoFocus}
        disabled={busy}
        placeholder={placeholder}
        aria-label={ariaLabel}
        onChange={(event) => onValueChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Tab' && !event.shiftKey && empty && suggestion) {
            event.preventDefault()
            onValueChange(suggestion)
            return
          }
          if (event.key === 'Enter' && !event.shiftKey) {
            event.preventDefault()
            submit()
          }
        }}
        className={cn('max-h-40 min-h-0 flex-1 overflow-x-hidden rounded-none border-0 bg-transparent px-0 shadow-none placeholder:overflow-hidden placeholder:text-ellipsis placeholder:whitespace-nowrap focus-visible:border-0 focus-visible:shadow-none disabled:bg-transparent', FIELD_CLASS[size])}
      />
      <div className="flex shrink-0 items-center gap-2">
        {empty && suggestion ? <Kbd className="hidden sm:inline-flex">Tab</Kbd> : null}
        {!empty && canSubmit && enterHint ? <Kbd className="hidden sm:inline-flex">{enterHint}</Kbd> : null}
        <IconButton
          type="submit"
          size="lg"
          variant="ghost"
          disabled={!canSubmit || busy}
          aria-label={submitLabel}
          title={submitLabel}
          className={cn('transition-colors', size === 'lg' ? 'size-11 rounded-xl' : 'size-9 rounded-lg', canSubmit && !busy ? SUBMIT_CLASS.ready : SUBMIT_CLASS.idle)}
        >
          {busy ? <Spinner className={size === 'lg' ? 'size-5' : 'size-4'} /> : <ArrowUp className={size === 'lg' ? 'size-5' : 'size-4'} aria-hidden="true" />}
        </IconButton>
      </div>
    </form>
  )
}

export default PromptComposer
