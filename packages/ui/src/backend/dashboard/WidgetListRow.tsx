"use client"

import * as React from 'react'
import Link from 'next/link'
import { ChevronRight } from 'lucide-react'
import { cn } from '@open-mercato/shared/lib/utils'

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
          <span className="min-w-0 truncate text-sm font-medium text-foreground">{title}</span>
          {titleBadge ? <span className="flex-none">{titleBadge}</span> : null}
        </span>
        {subtitle ? <span className="mt-0.5 block truncate text-xs text-muted-foreground">{subtitle}</span> : null}
      </span>
      <span className="flex flex-none items-center gap-2">
        <span className="text-right">
          {timestamp ? (
            <>
              <span className="block text-xs font-medium tabular-nums text-foreground">{timestamp.date}</span>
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
            className="size-4 flex-none text-muted-foreground transition-transform group-hover:translate-x-0.5 group-hover:text-foreground"
            aria-hidden="true"
          />
        ) : null}
      </span>
    </>
  )

  const rowClass = 'group flex items-center gap-3 p-3'

  return (
    <li className="overflow-hidden rounded-md border border-border bg-card">
      {href ? (
        <Link href={href} className={cn(rowClass, 'transition-colors hover:bg-muted/50')}>
          {body}
        </Link>
      ) : (
        <div className={rowClass}>{body}</div>
      )}
      {footer ? <div className="border-t border-border px-3 py-2 text-xs">{footer}</div> : null}
    </li>
  )
}
