"use client"

import * as React from 'react'
import { CalendarDays, Globe, Lock, MapPin, Plane, Target } from 'lucide-react'
import { cn } from '@open-mercato/shared/lib/utils'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { Avatar, AvatarStack } from '@open-mercato/ui/primitives/avatar'
import { Button } from '@open-mercato/ui/primitives/button'
import { useDateLocaleSettings } from '@open-mercato/ui/primitives/date-locale-settings'
import { formatAnchorClock, formatTimeLabel, formatTimeRangeLabel, type CalendarFormatSettings } from '../../lib/calendar/format'
import { tourAnchorProps } from '@open-mercato/shared/lib/guided-tours/anchor'
import type { CalendarItem, CalendarPlatform } from './types'

const SHOW_TIME_MIN_HEIGHT_PX = 44
// 2 lines of leading-4 (32px) + gap-0.5 (2px) + time line (16px) + sm:py-2 (16px) = 66px; keep slack for subpixel/ring.
const COMPACT_WRAP_TITLE_MIN_HEIGHT_PX = 72
const SHOW_META_MIN_HEIGHT_PX = 96
const WRAP_TITLE_MIN_HEIGHT_PX = 128
const MAX_VISIBLE_AVATARS = 3

const PLATFORM_LABELS: Record<CalendarPlatform, { key: string; fallback: string }> = {
  zoom: { key: 'customers.calendar.platform.zoom', fallback: 'Zoom' },
  meet: { key: 'customers.calendar.platform.meet', fallback: 'Meet' },
  slack: { key: 'customers.calendar.platform.slack', fallback: 'Slack' },
  teams: { key: 'customers.calendar.platform.teams', fallback: 'Teams' },
}

export type EventTone = {
  surfaceClassName: string
  titleClassName: string
  subClassName: string
  /**
   * Saturated type color for the leading accent bar; null or absent falls back to
   * the neutral token. Optional so tones built from the three class names alone
   * keep working.
   */
  accentColor?: string | null
  style?: React.CSSProperties
}

// 18% of the type color: enough fill to read the block against the grid (the
// previous 10% tint washed out on light surfaces) while the title stays legible.
const TINT_ALPHA_HEX = '2E'
const TINT_MIX_PERCENT = 18

/**
 * Icon/text color derived from a dictionary color: mixed toward the theme
 * foreground so light tenant colors (amber, yellow) stay readable on the tint.
 */
export function readableTypeColor(color: string): string {
  return `color-mix(in srgb, ${color} 70%, var(--foreground))`
}

function softTintStyle(color: string): React.CSSProperties {
  if (/^#[0-9a-fA-F]{6}$/.test(color)) return { backgroundColor: `${color}${TINT_ALPHA_HEX}` }
  return { backgroundColor: `color-mix(in srgb, ${color} ${TINT_MIX_PERCENT}%, transparent)` }
}

const BUSY_HATCH_BACKGROUND =
  'repeating-linear-gradient(45deg, transparent 0px, transparent 6px, var(--border) 6px, var(--border) 7px)'

export function calendarItemTitle(item: CalendarItem, t: ReturnType<typeof useT>) {
  const ext = item.external
  return ext?.redacted || ext?.kind === 'busy'
    ? t('customers.calendar.external.busy', 'Busy')
    : ext?.kind === 'focus_time'
      ? (item.title || t('customers.calendar.external.focusTime', 'Focus time'))
      : ext?.kind === 'out_of_office'
        ? (item.title || t('customers.calendar.external.outOfOffice', 'Out of office'))
        : (item.title || t('customers.calendar.grid.untitled', 'Untitled'))
}

export function resolveEventTone(item: CalendarItem, nowMs: number): EventTone {
  if (item.external) {
    const ext = item.external
    if (ext.redacted || ext.kind === 'busy') {
      return {
        surfaceClassName: 'bg-muted/70 border border-border',
        titleClassName: 'text-muted-foreground',
        subClassName: 'text-muted-foreground',
        accentColor: null,
        style: { backgroundImage: BUSY_HATCH_BACKGROUND },
      }
    }
    if (!ext.busy) {
      return {
        surfaceClassName: 'bg-transparent border border-dashed border-border',
        titleClassName: 'text-foreground',
        subClassName: 'text-muted-foreground',
        accentColor: null,
      }
    }
    return {
      surfaceClassName: 'bg-muted/50 border border-border/80',
      titleClassName: 'text-foreground',
      subClassName: 'text-muted-foreground',
      accentColor: null,
    }
  }
  if (item.status === 'canceled') {
    return {
      surfaceClassName: 'bg-muted/60',
      titleClassName: 'text-muted-foreground line-through',
      subClassName: 'text-muted-foreground/70',
      accentColor: null,
    }
  }
  if (item.status === 'done' || item.end.getTime() < nowMs) {
    return {
      surfaceClassName: 'bg-muted',
      titleClassName: 'text-muted-foreground',
      subClassName: 'text-muted-foreground',
      accentColor: null,
    }
  }
  if (item.color) {
    return {
      surfaceClassName: '',
      titleClassName: 'text-foreground',
      subClassName: 'text-muted-foreground',
      accentColor: item.color,
      style: softTintStyle(item.color),
    }
  }
  return {
    surfaceClassName: 'bg-muted/60',
    titleClassName: 'text-foreground',
    subClassName: 'text-muted-foreground',
    accentColor: null,
  }
}

type AccentBarProps = { color: string | null }

/** Leading type-color bar shared by the time-grid blocks and the overflow stack. */
export function EventAccentBar({ color }: AccentBarProps) {
  return (
    <span
      aria-hidden
      className={cn('absolute inset-y-1 start-0 w-1 rounded-full', !color && 'bg-muted-foreground/60')}
      style={color ? { backgroundColor: color } : undefined}
    />
  )
}

export function formatTimeRange(
  locale: string,
  start: Date,
  end: Date,
  settings?: CalendarFormatSettings,
): string {
  return formatTimeRangeLabel(locale, start, end, settings)
}

function participantLabel(participant: CalendarItem['participants'][number]): string {
  return participant.name ?? participant.email ?? '?'
}

type LocationMetaProps = {
  item: CalendarItem
  subClassName: string
  accentColor: string | null
}

function LocationMeta({ item, subClassName, accentColor }: LocationMetaProps) {
  const t = useT()
  if (!item.location || !item.locationKind) return null
  const iconStyle = accentColor ? { color: readableTypeColor(accentColor) } : undefined
  if (item.locationKind === 'platform' && item.platform) {
    const platform = PLATFORM_LABELS[item.platform]
    return (
      <span className={cn('truncate text-xs', subClassName)}>
        {t('customers.calendar.grid.onPlatform', 'on {platform}', { platform: t(platform.key, platform.fallback) })}
      </span>
    )
  }
  if (item.locationKind === 'url') {
    return (
      <>
        <Globe className={cn('size-4 shrink-0', !accentColor && subClassName)} style={iconStyle} aria-hidden />
        <span className="truncate text-xs text-foreground">{item.location}</span>
      </>
    )
  }
  return (
    <>
      <MapPin className={cn('size-4 shrink-0', !accentColor && subClassName)} style={iconStyle} aria-hidden />
      <span className="truncate text-xs text-foreground">
        {t('customers.calendar.grid.venue', 'Venue: {name}', { name: item.location })}
      </span>
    </>
  )
}

export type EventBlockProps = {
  item: CalendarItem
  top: number
  height: number
  insetInlineStart: string
  width: string
  conflicted: boolean
  conflictDescription?: string
  highlighted: boolean
  selected?: boolean
  nowMs: number
  /** Narrow packed slot: tighter padding and the start time alone instead of the full range. */
  compact?: boolean
} & Omit<React.ComponentProps<typeof Button>, 'style' | 'children'>

export const EventBlock = React.forwardRef<HTMLButtonElement, EventBlockProps>(function EventBlock(
  {
    item,
    top,
    height,
    insetInlineStart,
    width,
    conflicted,
    conflictDescription,
    highlighted,
    selected,
    nowMs,
    compact = false,
    className,
    ...buttonProps
  },
  ref,
) {
  const t = useT()
  const locale = useLocale()
  const dateSettings = useDateLocaleSettings()
  const tone = resolveEventTone(item, nowMs)
  const ext = item.external ?? null
  const isBusyRedacted = Boolean(ext && (ext.redacted || ext.kind === 'busy'))
  const title = calendarItemTitle(item, t)
  const ExternalGlyph = isBusyRedacted || ext?.isPrivate
    ? Lock
    : ext?.kind === 'focus_time'
      ? Target
      : ext?.kind === 'out_of_office'
        ? Plane
        : ext
          ? CalendarDays
          : null
  const externalSourceLabel = ext?.sourceLabelKey ? t(ext.sourceLabelKey, ext.sourceLabelKey) : undefined
  const timeRange = formatTimeRange(locale, item.start, item.end, dateSettings)
  const visibleTime = compact ? formatTimeLabel(locale, item.start, dateSettings) : timeRange
  const fullLabel = `${title}, ${timeRange}`
  const showTime = height >= SHOW_TIME_MIN_HEIGHT_PX
  const wrapTitle = height >= WRAP_TITLE_MIN_HEIGHT_PX
  const canWrapTitle = wrapTitle || (compact && height >= COMPACT_WRAP_TITLE_MIN_HEIGHT_PX)
  const hasMetaContent = item.participants.length > 0 || (item.location !== null && item.locationKind !== null)
  const showMeta = height >= SHOW_META_MIN_HEIGHT_PX && hasMetaContent
  const visibleParticipants = item.participants.slice(0, MAX_VISIBLE_AVATARS)
  const overflowCount = item.participants.length - visibleParticipants.length

  return (
    <Button
      ref={ref}
      type="button"
      variant="ghost"
      aria-label={fullLabel}
      aria-description={conflictDescription}
      title={conflictDescription ? `${fullLabel} · ${conflictDescription}` : fullLabel}
      {...(ext ? {} : tourAnchorProps('customers.calendar.event', {
        id: String(item.raw.id),
        time: formatAnchorClock(item.start, dateSettings.timeZone),
      }))}
      className={cn(
        'pointer-events-auto absolute h-auto flex-col items-start justify-start gap-0.5 whitespace-normal overflow-hidden rounded-md ps-3 pe-1.5 text-start outline-none hover:bg-muted/70',
        !compact && 'sm:gap-1 sm:ps-4 sm:pe-3',
        height >= SHOW_TIME_MIN_HEIGHT_PX ? 'py-1 sm:py-2' : 'py-0.5 sm:py-1',
        tone.surfaceClassName,
        conflicted && 'ring-1 ring-status-warning-icon',
        selected && 'shadow-md ring-2 ring-primary/40',
        highlighted && 'motion-safe:animate-pulse',
        conflicted || highlighted || selected ? 'z-30' : 'z-10',
        'focus-visible:z-30 focus-visible:ring-2 focus-visible:ring-ring',
        className,
      )}
      style={{ top, height, insetInlineStart, width, ...tone.style }}
      {...buttonProps}
    >
      <EventAccentBar color={tone.accentColor ?? null} />
      <span className={cn('flex w-full items-center gap-1 text-xs font-semibold leading-4', tone.titleClassName)}>
        {ExternalGlyph ? (
          <ExternalGlyph
            className="size-3.5 shrink-0 text-muted-foreground"
            aria-label={externalSourceLabel}
            aria-hidden={externalSourceLabel ? undefined : true}
          />
        ) : null}
        <span className={cn('min-w-0 flex-1', canWrapTitle ? 'line-clamp-2' : 'truncate')}>
          {title}
        </span>
      </span>
      {showTime ? (
        <span className={cn('w-full truncate text-overline tracking-wide', tone.subClassName)}>
          {visibleTime}
        </span>
      ) : null}
      {showMeta ? (
        <span className="mt-auto flex w-full min-w-0 items-center gap-1.5">
          {visibleParticipants.length > 0 ? (
            <>
              <AvatarStack size="xs" max={MAX_VISIBLE_AVATARS} className="shrink-0 gap-px [&>*:not(:first-child)]:-ml-1">
                {visibleParticipants.map((participant, index) => (
                  <Avatar key={participant.userId ?? participant.email ?? index} size="xs" label={participantLabel(participant)} />
                ))}
              </AvatarStack>
              {overflowCount > 0 ? (
                <span className={cn('shrink-0 text-xs', tone.subClassName)}>+{overflowCount}</span>
              ) : null}
            </>
          ) : null}
          <span className="ms-auto flex min-w-0 items-center gap-1.5">
            <LocationMeta item={item} subClassName={tone.subClassName} accentColor={item.color} />
          </span>
        </span>
      ) : null}
    </Button>
  )
})

EventBlock.displayName = 'EventBlock'
