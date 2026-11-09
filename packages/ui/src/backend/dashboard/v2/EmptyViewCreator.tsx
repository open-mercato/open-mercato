"use client"

import * as React from 'react'
import { ArrowUp, Clock, LayoutGrid, TrendingUp, Users, type LucideIcon } from 'lucide-react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { cn } from '@open-mercato/shared/lib/utils'
import { Button } from '@open-mercato/ui/primitives/button'
import { IconButton } from '@open-mercato/ui/primitives/icon-button'
import { Kbd } from '@open-mercato/ui/primitives/kbd'
import { Textarea } from '@open-mercato/ui/primitives/textarea'
import { AiOrb } from './AiOrb'

const EXAMPLES: ReadonlyArray<{ key: 'sales' | 'operations' | 'crm'; Icon: LucideIcon }> = [
  { key: 'sales', Icon: TrendingUp },
  { key: 'operations', Icon: Clock },
  { key: 'crm', Icon: Users },
]

const ROTATE_MS = 3600

/** Violet focus treatment shared by the AI prompt boxes on the dashboard. */
export const AI_PROMPT_FOCUS_CLASS = 'focus-visible:border-chart-violet focus-visible:shadow-none focus-visible:ring-4 focus-visible:ring-brand-violet/25'

const SUBMIT_CLASS = {
  ready: 'bg-brand-violet text-brand-violet-foreground hover:bg-brand-violet/90 hover:text-brand-violet-foreground',
  idle: 'bg-brand-violet-soft text-chart-violet disabled:bg-brand-violet-soft disabled:text-chart-violet disabled:opacity-100',
} as const

export type EmptyViewCreatorProps = {
  /** Hands the described goal to the contextual creator. */
  onCompose: (goal: string) => void
  /** Opens the widget catalog for people who prefer to pick widgets themselves. */
  onAddManually?: () => void
}

/**
 * First screen of a new, empty view: one prompt box that hands the goal to the contextual creator,
 * three example goals, and a quiet way out to the widget catalog. Tab accepts the rotating suggestion.
 */
export function EmptyViewCreator({ onCompose, onAddManually }: EmptyViewCreatorProps) {
  const t = useT()
  const [goal, setGoal] = React.useState('')
  const [index, setIndex] = React.useState(0)
  const suggestions = React.useMemo(() => EXAMPLES.map(({ key }) => t(`dashboard.v2.compose.examples.${key}`)), [t])
  const empty = goal.trim().length === 0
  const suggestion = suggestions[index] ?? ''
  const canSubmit = goal.trim().length >= 3

  React.useEffect(() => {
    if (!empty) return
    const timer = window.setInterval(() => setIndex((current) => (current + 1) % suggestions.length), ROTATE_MS)
    return () => window.clearInterval(timer)
  }, [empty, suggestions.length])

  const submit = () => {
    if (!canSubmit) return
    onCompose(goal.trim())
  }

  return (
    <section className="mx-auto flex w-full max-w-2xl flex-col items-center gap-6 rounded-2xl bg-card px-6 py-10 text-center shadow-xs" data-slot="empty-view-creator">
      <AiOrb className="size-16" />
      <h2 className="text-2xl tracking-tight text-foreground">{t('dashboard.v2.creator.title')}</h2>
      <form className="relative w-full text-left" onSubmit={(event) => { event.preventDefault(); submit() }}>
        <Textarea
          value={goal}
          rows={1}
          autoResize
          autoFocus
          placeholder={suggestion}
          aria-label={t('dashboard.v2.creator.title')}
          onChange={(event) => setGoal(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Tab' && !event.shiftKey && empty && suggestion) {
              event.preventDefault()
              setGoal(suggestion)
              return
            }
            if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault()
              submit()
            }
          }}
          className={cn('min-h-16 max-h-40 rounded-2xl py-5 pl-5 pr-32 text-base leading-6 shadow-xs', AI_PROMPT_FOCUS_CLASS)}
        />
        <div className="absolute inset-y-0 right-3 flex items-center gap-2">
          {empty ? <Kbd className="hidden sm:inline-flex">Tab</Kbd> : null}
          <IconButton
            type="submit"
            size="lg"
            variant="ghost"
            disabled={!canSubmit}
            aria-label={t('dashboard.v2.compose.generate')}
            title={t('dashboard.v2.compose.generate')}
            className={cn('size-11 rounded-xl transition-colors', canSubmit ? SUBMIT_CLASS.ready : SUBMIT_CLASS.idle)}
          >
            <ArrowUp className="size-5" aria-hidden="true" />
          </IconButton>
        </div>
      </form>
      <div className="flex flex-wrap justify-center gap-2">
        {EXAMPLES.map(({ key, Icon }) => (
          <Button
            key={key}
            type="button"
            variant="outline"
            size="sm"
            className="rounded-full bg-card font-normal text-foreground shadow-xs"
            onClick={() => onCompose(t(`dashboard.v2.compose.examples.${key}`))}
            title={t(`dashboard.v2.compose.examples.${key}`)}
          >
            <Icon className="size-4 text-brand-violet" aria-hidden="true" />
            {t(`dashboard.v2.creator.examples.${key}`)}
          </Button>
        ))}
      </div>
      {onAddManually ? (
        <div className="flex w-full items-center gap-4 pt-2">
          <span className="h-px flex-1 bg-border" aria-hidden="true" />
          <Button type="button" variant="outline" className="rounded-xl bg-card shadow-xs" onClick={onAddManually}>
            <LayoutGrid className="size-4" aria-hidden="true" />
            {t('dashboard.v2.creator.manual')}
          </Button>
          <span className="h-px flex-1 bg-border" aria-hidden="true" />
        </div>
      ) : null}
    </section>
  )
}

export default EmptyViewCreator
