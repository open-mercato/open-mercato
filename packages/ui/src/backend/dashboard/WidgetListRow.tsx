"use client"

import * as React from 'react'
import Link from 'next/link'
import { ArrowRight, ChevronRight } from 'lucide-react'
import { cn } from '@open-mercato/shared/lib/utils'
import { LinkButton } from '@open-mercato/ui/primitives/link-button'

export type WidgetListRowTimestamp = {
  date: string
  time: string
}

export function formatWidgetRowTimestamp(
  value: string | null | undefined,
  locale?: string,
): WidgetListRowTimestamp | null {
  if (!value) return null
  const parsed = new Date(value)
  if (Number.isNaN(parsed.getTime())) return null
  return {
    date: parsed.toLocaleDateString(locale ?? undefined, { dateStyle: 'medium' }),
    time: parsed.toLocaleTimeString(locale ?? undefined, { timeStyle: 'short' }),
  }
}

export type WidgetListRowProps = {
  href?: string | null
  leading?: React.ReactNode
  title: React.ReactNode
  /** Small marker rendered beside the title, e.g. a "New" Tag; kept outside the truncated span. */
  titleBadge?: React.ReactNode
  subtitle?: React.ReactNode
  /** Main figure of the row, e.g. an amount; shown right-aligned above the timestamp. */
  value?: React.ReactNode
  timestamp?: WidgetListRowTimestamp | null
  timestampFallback?: string
  /** Extra line under the time, e.g. a relative "za 2 dni" label. */
  timeSecondary?: React.ReactNode
  /** Small accessory rendered beside the timestamp block, e.g. a dictionary color dot. */
  trailingAccessory?: React.ReactNode
  /** Secondary actions rendered below the row; kept outside the row link so nested anchors never occur. */
  footer?: React.ReactNode
}

export function WidgetListRow({
  href,
  leading,
  title,
  titleBadge,
  subtitle,
  value,
  timestamp,
  timestampFallback,
  timeSecondary,
  trailingAccessory,
  footer,
}: WidgetListRowProps) {
  const body = (
    <>
      {leading ? <span className="flex-none">{leading}</span> : null}
      <span className="min-w-0 flex-1">
        <span className="flex min-w-0 items-center gap-2">
          <span className="min-w-0 truncate text-sm text-foreground">{title}</span>
          {titleBadge ? <span className="flex-none">{titleBadge}</span> : null}
        </span>
        {subtitle ? <span className="mt-0.5 block truncate text-xs text-muted-foreground">{subtitle}</span> : null}
      </span>
      <span className="flex flex-none items-center gap-2">
        <span className="text-right">
          {value ? <span className="block text-sm tabular-nums text-foreground">{value}</span> : null}
          {timestamp ? (
            <>
              <span className={cn('block text-xs tabular-nums', value ? 'text-muted-foreground' : 'text-foreground')}>{timestamp.date}</span>
              <span className="block tabular-nums text-xs text-muted-foreground">{timestamp.time}</span>
            </>
          ) : timestampFallback ? (
            <span className="block text-xs text-muted-foreground">{timestampFallback}</span>
          ) : null}
          {timeSecondary ? <span className="block text-xs text-muted-foreground">{timeSecondary}</span> : null}
        </span>
        {trailingAccessory}
        {href ? (
          <ChevronRight
            className="size-4 flex-none text-muted-foreground opacity-60 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100"
            aria-hidden="true"
          />
        ) : null}
      </span>
    </>
  )

  const rowClass = 'group flex items-center gap-3 rounded-md px-2 py-2'

  return (
    <li className="-mx-2">
      {href ? (
        <Link href={href} className={cn(rowClass, 'transition-colors hover:bg-muted/50')}>
          {body}
        </Link>
      ) : (
        <div className={rowClass}>{body}</div>
      )}
      {footer ? <div className="px-2 pb-2 text-xs">{footer}</div> : null}
    </li>
  )
}

export type WidgetSeeAllLinkProps = {
  href: string
  label: string
}

/** Link under a widget list that opens the full list page of those records. */
export function WidgetSeeAllLink({ href, label }: WidgetSeeAllLinkProps) {
  return (
    <LinkButton asChild size="sm">
      <Link href={href}>
        {label}
        <ArrowRight aria-hidden="true" />
      </Link>
    </LinkButton>
  )
}
